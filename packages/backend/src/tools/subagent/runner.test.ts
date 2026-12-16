import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	InlineExtension,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import type { PermissionGate } from "../../permissions/gate";
import type { PermissionGateOptions } from "../../permissions/host-gate";
import { openOrCreateChildSessionManager, resolveResumeSessionFile } from "./resume-session";

const mocks = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	gateOptions: [] as Array<PermissionGateOptions | undefined>,
	extensionFactories: [] as InlineExtension[],
}));

vi.mock("../../session-engine/sdk", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../session-engine/sdk")>();
	return {
		...actual,
		createAgentSession: mocks.createAgentSession,
		DefaultResourceLoader: class extends actual.DefaultResourceLoader {
			constructor(options: ConstructorParameters<typeof actual.DefaultResourceLoader>[0]) {
				super(options);
				if (options?.extensionFactories?.length) {
					mocks.extensionFactories = options.extensionFactories;
				}
			}
		},
	};
});

vi.mock("../../permissions/host-gate", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../permissions/host-gate")>();
	return {
		...actual,
		makePermissionGateExtensions: (agentDir: string, options?: PermissionGateOptions) => {
			mocks.gateOptions.push(options);
			return actual.makePermissionGateExtensions(agentDir, options);
		},
	};
});

import { spawnBotChildSession } from "./runner";

const tempDirs: string[] = [];

afterEach(() => {
	mocks.createAgentSession.mockReset();
	mocks.gateOptions.length = 0;
	mocks.extensionFactories = [];
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function realpathNative(targetPath: string): string {
	return typeof realpathSync.native === "function"
		? realpathSync.native(targetPath)
		: realpathSync(targetPath);
}

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

it("resolves a valid session file inside subagentSessionsRoot and reopens it via SessionManager.open", async () => {
	const agentDir = makeTempDir("drone-resume-agent-");
	const projectDir = makeTempDir("drone-resume-proj-");
	const sessionsRoot = join(agentDir, "sessions-subagents");
	const childDir = join(sessionsRoot, "proj");
	mkdirSync(childDir, { recursive: true });

	const initial = await openOrCreateChildSessionManager({
		canonicalCwd: realpathNative(projectDir),
		sessionsRoot,
		childDir,
	});
	const sessionId = initial.getSessionId();
	const sessionFile = initial.getSessionFile();
	expect(sessionFile).toBeTruthy();
	if (!sessionFile) throw new Error("expected persisted sessionFile");
	// Flush a header entry so the file exists on disk for SessionManager.open.
	writeFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: sessionId,
			timestamp: new Date().toISOString(),
			cwd: realpathNative(projectDir),
		})}\n`,
	);

	expect(resolveResumeSessionFile(sessionFile, sessionsRoot)).toBe(realpathNative(sessionFile));

	const reopened = await openOrCreateChildSessionManager({
		canonicalCwd: realpathNative(projectDir),
		sessionsRoot,
		childDir,
		resumeSessionFile: sessionFile,
	});
	expect(reopened.getSessionId()).toBe(sessionId);
	expect(reopened.getSessionFile()).toBe(realpathNative(sessionFile));
});

it("rejects resumeSessionFile escaping subagentSessionsRoot via traversal or symlink", () => {
	const agentDir = makeTempDir("drone-resume-escape-");
	const outsideDir = makeTempDir("drone-resume-outside-");
	const sessionsRoot = join(agentDir, "sessions-subagents");
	mkdirSync(sessionsRoot, { recursive: true });

	const outsideFile = join(outsideDir, "other.jsonl");
	writeFileSync(outsideFile, "{}\n");
	const escapeLink = join(sessionsRoot, "escape.jsonl");
	symlinkSync(outsideFile, escapeLink, "file");
	const escapeDirLink = join(sessionsRoot, "escape-dir");
	symlinkSync(outsideDir, escapeDirLink, "dir");
	const hardLink = join(sessionsRoot, "hardlink.jsonl");
	linkSync(outsideFile, hardLink);
	const subDir = join(sessionsRoot, "subdir");
	mkdirSync(subDir, { recursive: true });

	expect(() => resolveResumeSessionFile(outsideFile, sessionsRoot)).toThrow(/resume-session-outside-root/);
	expect(() => resolveResumeSessionFile(escapeLink, sessionsRoot)).toThrow(/resume-session-symlink/);
	expect(() => resolveResumeSessionFile(join(escapeDirLink, "other.jsonl"), sessionsRoot)).toThrow(
		/resume-session-outside-root/,
	);
	expect(() => resolveResumeSessionFile(hardLink, sessionsRoot)).toThrow(/resume-session-invalid/);
	expect(() => resolveResumeSessionFile(subDir, sessionsRoot)).toThrow(/resume-session-invalid/);
	expect(() => resolveResumeSessionFile("relative/file.jsonl", sessionsRoot)).toThrow(
		/resume-session-invalid/,
	);
	expect(() => resolveResumeSessionFile(join(sessionsRoot, "..", "outside.jsonl"), sessionsRoot)).toThrow(
		/resume-session-(?:invalid|outside-root)/,
	);
	if (process.platform !== "win32") {
		const fifoPath = join(sessionsRoot, "pipe.jsonl");
		execFileSync("mkfifo", [fifoPath]);
		expect(() => resolveResumeSessionFile(fifoPath, sessionsRoot)).toThrow(/resume-session-invalid/);
	}
});

type ToolCallHandler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

function extractPermissionGateRunner(cwd: string) {
	const gateExt = mocks.extensionFactories.find(
		(ext): ext is Exclude<InlineExtension, (...args: never[]) => unknown> =>
			typeof ext !== "function" && "name" in ext && ext.name === "permission-gate",
	);
	if (!gateExt) throw new Error("Expected permission-gate inline extension");
	let handler: ToolCallHandler | undefined;
	gateExt.factory({
		on: (name: string, fn: ToolCallHandler) => {
			if (name === "tool_call") handler = fn;
		},
	} as unknown as ExtensionAPI);
	if (!handler) throw new Error("Expected tool_call handler on permission-gate");
	const ctx = { cwd } as unknown as ExtensionContext;
	return (toolName: string, input: unknown) =>
		handler?.(
			{ type: "tool_call", toolCallId: "tc-rundir", toolName, input } as unknown as ToolCallEvent,
			ctx,
		);
}

function mockFakeAgentSession(sessionId: string) {
	mocks.createAgentSession.mockResolvedValueOnce({
		session: {
			sessionId,
			extensionRunner: { emit: vi.fn(async () => undefined) },
			subscribe: vi.fn(() => () => undefined),
			prompt: vi.fn(async () => undefined),
			abort: vi.fn(async () => undefined),
			dispose: vi.fn(),
			bindExtensions: vi.fn(async () => undefined),
			getSessionStats: vi.fn(() => ({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
			})),
			getActiveToolNames: vi.fn(() => []),
			setActiveToolsByName: vi.fn(),
			model: undefined,
		},
	});
}

function spawnRunDirChild(params: {
	agentDir: string;
	projectDir: string;
	runDir: string;
	rawData: string;
	gate?: PermissionGate;
}) {
	return spawnBotChildSession(
		{
			eventBus: { on: vi.fn(() => () => undefined), emit: vi.fn() },
			getModelRuntime: vi.fn(async () => ({
				getModel: vi.fn(),
				getAvailable: vi.fn(async () => []),
			})) as never,
			getSubagentModel: vi.fn(async () => undefined),
			...(params.gate ? { gate: params.gate } : {}),
			parentMode: () => "fullAccess",
			projectTrust: { cwd: params.projectDir, trusted: true },
			agentDir: params.agentDir,
		},
		{
			botId: "analysis",
			cwd: params.projectDir,
			tools: ["read", "write", "bash"],
			extensions: [],
			skills: [],
			promptSegments: [],
			parentSessionId: "parent-session",
			depth: 1,
			parentHasUser: true,
			permission: "full",
			runDir: params.runDir,
			protectedDataDirs: [params.rawData],
			isolationVerified: false,
		},
	);
}

it("forwards runDir/protectedDataDirs/isolationVerified to makePermissionGateExtensions and enforces L1 guard in fullAccess", async () => {
	const agentDir = makeTempDir("drone-runner-rundir-agent-");
	const projectDir = realpathNative(makeTempDir("drone-runner-rundir-proj-"));
	const rawData = join(projectDir, "data", "raw");
	const runDir = join(projectDir, ".drone-runs", "s1", "t4", "a1");
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	mkdirSync(rawData, { recursive: true });
	mkdirSync(runDir, { recursive: true });

	const confirms: Array<{ title: string; message: string }> = [];
	const fakeGate = {
		confirm: vi.fn(async (title: string, message: string) => {
			confirms.push({ title, message });
			return false;
		}),
	} as unknown as PermissionGate;

	mockFakeAgentSession("child-rundir-1");
	const handle = await spawnRunDirChild({ agentDir, projectDir, runDir, rawData, gate: fakeGate });
	expect(handle.effectiveMode).toBe("fullAccess");
	expect(mocks.gateOptions.at(-1)?.getRunDir?.()).toEqual({
		runDir,
		protectedDataDirs: [rawData],
		isolationVerified: false,
		interactive: true,
	});
	const runTool = extractPermissionGateRunner(projectDir);
	expect(await runTool("write", { path: "data/raw/x.fastq", content: "bad" })).toMatchObject({
		block: true,
		reason: expect.stringContaining("protected"),
	});
	expect(await runTool("write", { path: "results/outside.txt", content: "bad" })).toMatchObject({
		block: true,
	});
	expect(confirms).toHaveLength(0);
	expect(await runTool("bash", { command: "echo hi" })).toMatchObject({ block: true });
	expect(confirms).toHaveLength(1);
	await handle.dispose();

	mockFakeAgentSession("child-rundir-2");
	const bgHandle = await spawnRunDirChild({ agentDir, projectDir, runDir, rawData });
	expect(mocks.gateOptions.at(-1)?.getRunDir?.()).toEqual({
		runDir,
		protectedDataDirs: [rawData],
		isolationVerified: false,
		interactive: false,
	});
	const runBgTool = extractPermissionGateRunner(projectDir);
	expect(await runBgTool("bash", { command: "echo hi" })).toMatchObject({
		block: true,
		reason: expect.stringContaining("fail-closed"),
	});
	await bgHandle.dispose();
});
