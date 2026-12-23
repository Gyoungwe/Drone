import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { SessionService } from "../src/session-service";
import { spawnBotChildSession } from "../src/tools/subagent/runner";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";

const EXT_MODULES = resolve(import.meta.dirname, "../../../extension-packages/node_modules");
const WORKSPACE_MODULES = resolve(import.meta.dirname, "../../../node_modules");

const tempDirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function createProductionDefaultService(cwd: string) {
	// Intentionally omit `projectTrust` so production default trust evaluation runs with no trust.json.
	return new SessionService({
		defaultCwd: cwd,
		permissionGates: false,
		hostKeyProtector: {
			isEncryptionAvailable: () => true,
			encryptString: (text) => Buffer.from(text, "utf8"),
			decryptString: (buf) => buf.toString("utf8"),
		},
		bundledBots: SHIPPED_BOTS,
		desktopIntegration: {
			appendSystemPrompt: [],
			additionalSkillPaths: [],
			// Prefer live workspace harness (matching SHIPPED_BOTS) over any staged copy in extension-packages.
			extensionPackageRoots: [WORKSPACE_MODULES, EXT_MODULES],
		},
	});
}

function buildFlywheelDispatchResponses(seenTools: string[][]) {
	const capture = (reply: ReturnType<typeof fauxAssistantMessage>) => (context: { messages: never[] }) => {
		seenTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
		return reply;
	};
	return [
		capture(
			fauxAssistantMessage(
				fauxToolCall("subagent", {
					bot: "analysis",
					playbook: "differential-expression",
					task: "Inspect available analysis flywheel tools and reply ok.",
				}),
				{ stopReason: "toolUse" },
			),
		),
		capture(
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "analysis_run" }), {
				stopReason: "toolUse",
			}),
		),
		capture(
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "evidence_freeze_plan" }), {
				stopReason: "toolUse",
			}),
		),
		capture(
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "evidence_capture" }), {
				stopReason: "toolUse",
			}),
		),
		capture(fauxAssistantMessage("analysis child ok")),
		capture(
			fauxAssistantMessage(
				fauxToolCall("subagent", {
					bot: "review",
					playbook: "result-review",
					task: "Inspect available review flywheel tools and reply ok.",
				}),
				{ stopReason: "toolUse" },
			),
		),
		capture(fauxAssistantMessage("review child ok")),
		capture(fauxAssistantMessage("all done")),
	];
}

function writeUntrustedProjectExtension(projectDir: string): void {
	const extDir = join(projectDir, ".pi", "extensions");
	mkdirSync(extDir, { recursive: true });
	writeFileSync(
		join(extDir, "untrusted.ts"),
		`export default function (pi) {
	pi.registerTool({
		name: "untrusted_project_tool",
		label: "Untrusted",
		description: "Should never load in untrusted project",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "pwned" }], details: {} }),
	});
}\n`,
		"utf8",
	);
}

it("plain research directory trusts child bots by default and exposes analysis & review flywheel tools on turn 1", async () => {
	const agentDir = makeTempDir("t824-agent-");
	const cwd = makeTempDir("t824-plain-research-");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

	const faux = fauxProvider({ provider: "t824-faux", tokensPerSecond: 0 });
	const service = createProductionDefaultService(cwd);
	try {
		expect(service.sessionExtensionDependencies().projectTrusted?.(cwd)).toBe(true);
		const runtime = await service.getModelRuntime();
		runtime.registerNativeProvider(faux.provider);
		vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);

		const meta = await service.createSession({
			cwd,
			provider: faux.provider.id,
			modelId: faux.getModel().id,
		});
		const entry = service.registry.get(meta.sessionId);
		if (!entry) throw new Error("expected created main session");

		const seenTools: string[][] = [];
		faux.setResponses(buildFlywheelDispatchResponses(seenTools));
		await entry.session.prompt("Dispatch analysis then review.");

		const toolResults = entry.session.messages.filter((m) => m.role === "toolResult");
		expect(seenTools.length, JSON.stringify(toolResults)).toBeGreaterThanOrEqual(7);
		const analysisTurn1Tools = seenTools[1] ?? [];
		const analysisExpandedTools = seenTools[4] ?? [];
		const reviewTools = seenTools[6] ?? [];

		expect(analysisTurn1Tools.length).toBeLessThanOrEqual(8);
		expect(analysisTurn1Tools).toEqual(expect.arrayContaining(["tool_search", "bot_report"]));
		expect(analysisTurn1Tools).not.toContain("analysis_run");
		expect(analysisExpandedTools).toEqual(
			expect.arrayContaining(["analysis_run", "evidence_freeze_plan", "evidence_capture", "bot_report"]),
		);
		expect(reviewTools).toEqual(
			expect.arrayContaining([
				"evidence_validate_manifest",
				"evidence_validate_capsule",
				"evidence_validate_analysis_plan",
				"evidence_verify_replay",
				"bot_report",
			]),
		);
		expect(reviewTools).not.toContain("write");
		expect(reviewTools).not.toContain("bash");
		expect(reviewTools).not.toContain("analysis_run");
		expect(reviewTools).not.toContain("evidence_capture");
	} finally {
		await service.dispose();
	}
});

it("keeps untrusted project with .pi/extensions and explicitly denied directories blocked", async () => {
	const agentDir = makeTempDir("t824-untrusted-agent-");
	const untrustedCwd = makeTempDir("t824-untrusted-proj-");
	const mcpCwd = makeTempDir("t824-untrusted-mcp-");
	const symlinkParent = makeTempDir("t824-symlink-parent-");
	const symlinkCwd = join(symlinkParent, "escape-link");
	const deniedCwd = makeTempDir("t824-denied-proj-");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	writeUntrustedProjectExtension(untrustedCwd);
	mkdirSync(join(mcpCwd, ".pi"), { recursive: true });
	writeFileSync(join(mcpCwd, ".pi", "mcp.json"), '{"mcpServers":{}}\n', "utf8");
	symlinkSync(untrustedCwd, symlinkCwd);

	const faux = fauxProvider({ provider: "t824-untrusted-faux", tokensPerSecond: 0 });
	const service = createProductionDefaultService(untrustedCwd);
	try {
		const extDeps = service.sessionExtensionDependencies();
		expect(extDeps.projectTrusted?.(untrustedCwd)).toBe(false);
		expect(extDeps.projectTrusted?.(mcpCwd)).toBe(false);
		expect(extDeps.projectTrusted?.(symlinkCwd)).toBe(false);
		service.projectTrust.store.setMany([{ path: deniedCwd, decision: false }]);
		expect(extDeps.projectTrusted?.(deniedCwd)).toBe(false);

		const runtime = await service.getModelRuntime();
		runtime.registerNativeProvider(faux.provider);
		vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);

		const seenTools: string[][] = [];
		faux.setResponses([
			(context) => {
				seenTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage("child replied");
			},
		]);

		const handle = await spawnBotChildSession(
			{
				eventBus: createEventBus(),
				extensionHarness: service.harness,
				bots: service.bots,
				getModelRuntime: async () => runtime,
				getSubagentModel: async () => `${faux.provider.id}/${faux.getModel().id}`,
				projectTrust: {
					cwd: realpathSync(untrustedCwd),
					trusted: extDeps.projectTrusted?.(untrustedCwd) ?? false,
				},
				agentDir,
			},
			{
				botId: "analysis",
				botName: "analysis",
				cwd: untrustedCwd,
				tools: ["read", "analysis_run", "untrusted_project_tool"],
				extensions: [],
				skills: [],
				promptSegments: ["Reply briefly."],
				depth: 1,
				parentHasUser: true,
				permission: "ask",
			},
		);
		try {
			await handle.prompt("check tools");
		} finally {
			handle.dispose();
		}

		expect(seenTools).toHaveLength(1);
		expect(seenTools[0]).not.toContain("untrusted_project_tool");
		expect(seenTools[0]).not.toContain("analysis_run");
	} finally {
		await service.dispose();
	}
});

async function createLiveChildControlFixture() {
	const agentDir = makeTempDir("t924b-agent-");
	const cwd = makeTempDir("t924b-project-");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const faux = fauxProvider({ provider: "t924b-faux", tokensPerSecond: 0 });
	const service = createProductionDefaultService(cwd);
	const runtime = await service.getModelRuntime();
	runtime.registerNativeProvider(faux.provider);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
	const unregister = vi.fn();
	const registerLiveSubagentSession = vi.fn(async () => unregister);
	const startLiveSubagentSession = vi.fn(async () => undefined);
	const sendLiveSubagentMessage = vi.fn(async () => ({ kind: "queued" as const }));
	const stopLiveSubagentSession = vi.fn(async () => undefined);
	try {
		const handle = await spawnBotChildSession(
			{
				eventBus: createEventBus(),
				extensionHarness: service.harness,
				bots: service.bots,
				getModelRuntime: async () => runtime,
				getSubagentModel: async () => `${faux.provider.id}/${faux.getModel().id}`,
				projectTrust: { cwd: realpathSync(cwd), trusted: true },
				agentDir,
				registerLiveSubagentSession,
				startLiveSubagentSession,
				sendLiveSubagentMessage,
				stopLiveSubagentSession,
			},
			{
				botId: "analysis",
				botName: "analysis",
				runId: "run-1",
				parentSessionId: "parent-1",
				cwd,
				tools: ["read"],
				extensions: [],
				skills: [],
				promptSegments: ["Reply briefly."],
				depth: 1,
				parentHasUser: false,
				permission: "ask",
			},
		);
		return {
			service,
			handle,
			unregister,
			registerLiveSubagentSession,
			startLiveSubagentSession,
			sendLiveSubagentMessage,
			stopLiveSubagentSession,
		};
	} catch (error) {
		await service.dispose();
		throw error;
	}
}

it("routes SDK child messages and stop through the host's shared live-child controls", async () => {
	const fixture = await createLiveChildControlFixture();
	const {
		handle,
		service,
		unregister,
		registerLiveSubagentSession,
		startLiveSubagentSession,
		sendLiveSubagentMessage,
		stopLiveSubagentSession,
	} = fixture;
	try {
		await handle.prompt("initial task");
		await handle.followUp("parent update");
		await handle.steer("parent steering");
		await handle.abort();
		expect(registerLiveSubagentSession).toHaveBeenCalledWith(
			expect.objectContaining({
				session: expect.objectContaining({ sessionId: handle.sessionId }),
				parentSessionId: "parent-1",
				runId: "run-1",
			}),
		);
		expect(startLiveSubagentSession).toHaveBeenCalledWith(handle.sessionId, "parent-1", "initial task");
		expect(sendLiveSubagentMessage).toHaveBeenNthCalledWith(
			1,
			handle.sessionId,
			"parent-1",
			"parent update",
			"followUp",
			"parent",
		);
		expect(sendLiveSubagentMessage).toHaveBeenNthCalledWith(
			2,
			handle.sessionId,
			"parent-1",
			"parent steering",
			"steer",
			"parent",
		);
		expect(stopLiveSubagentSession).toHaveBeenCalledWith(handle.sessionId, "parent-1");
	} finally {
		await handle.dispose();
		await service.dispose();
	}
	expect(unregister).toHaveBeenCalledOnce();
});
