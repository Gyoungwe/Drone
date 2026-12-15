import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { SessionMeta } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import { resolveSessionContextUsage } from "../nsh-host/handlers/context-usage-map";
import { resolvePersistedSessionContextWindow } from "../nsh-host/handlers/session-context-window";
import { createSessionHandlers } from "../nsh-host/handlers/sessions";
import type { NshHostContext } from "../nsh-host/types";
import type { SessionEngine } from "../session-engine/engine";
import type { ModelRuntime } from "../session-engine/sdk";
import { SettingsService } from "../settings/settings";
import { SessionLifecycleService } from "./session-lifecycle";
import { SessionMessageService } from "./session-messages";
import { SessionResourceService } from "./session-resources";

const cleanups: Array<() => Promise<void>> = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(async () => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	for (const fn of cleanups.splice(0)) await fn();
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

const fakeRegistry = () => ({ list: () => [], get: () => undefined, delete: () => false });

function makeSessionRow(agentDir: string, cwd: string, id: string, name: string, path?: string) {
	return {
		id,
		path: path ?? join(agentDir, "sessions", `${id}.jsonl`),
		cwd,
		name,
		messageCount: 1,
		created: new Date("2026-12-16T00:00:00.000Z"),
		modified: new Date("2026-12-16T00:00:01.000Z"),
	};
}

function makeFakeSessionJsonl(id: string, cwd: string, userText: string): string {
	const header = { type: "session", version: 3, id, timestamp: "2026-12-16T00:00:00.000Z", cwd };
	const msg = {
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: "2026-12-16T00:00:01.000Z",
		message: { role: "user", content: [{ type: "text", text: userText }], timestamp: 1_700_000_001_000 },
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(msg)}`;
}

async function setupSessionSwitchHarness() {
	const agentDir = await makeTempDir("drone-perf-agent-");
	const projectDir = await makeTempDir("drone-perf-proj-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const sessionFile = join(agentDir, "sessions", "proj", "sess-1.jsonl");
	await mkdir(join(agentDir, "sessions", "proj"), { recursive: true });
	await writeFile(sessionFile, makeFakeSessionJsonl("sess-1", projectDir, "hello perf"), "utf8");

	const listAllSpy = vi.fn(async () => {
		await new Promise((r) => setTimeout(r, 8));
		return [makeSessionRow(agentDir, projectDir, "sess-1", "Perf Session", sessionFile)];
	});
	const archived = new Set<string>();
	const lifecycle = new SessionLifecycleService(
		fakeRegistry() as never,
		{ listAll: listAllSpy } as unknown as SessionEngine,
		projectDir,
		(id) => archived.has(id),
	);
	const messages = new SessionMessageService({
		runtime: {} as never,
		registry: fakeRegistry() as never,
		sessionEngine: {} as never,
		listAllSessions: () => lifecycle.listAll(),
		findSessionMeta: (id) => lifecycle.findSessionMeta(id),
		openSession: vi.fn(),
		requireSession: () => {
			throw new Error("not live");
		},
		log: { info: () => undefined },
	});
	const sessionPort = {
		listAllSessions: () => lifecycle.listAll(),
		findSessionMeta: (id: string) => lifecycle.findSessionMeta(id),
		invalidateListCache: () => lifecycle.invalidateListCache(),
		listActiveSessionRuntime: () => [],
		listArchivedSessionIds: async () => [...archived],
		peekSessionMessages: (id: string, knownMeta?: SessionMeta) => messages.peekSessionMessages(id, knownMeta),
		getSessionMessages: () => Promise.resolve([]),
		getTodos: () => Promise.resolve([]),
		listPendingAsks: () => [],
		getContextUsage: () => Promise.resolve(null),
	};
	const ctx: NshHostContext = {
		backend: { sessions: sessionPort as never },
		agentDir,
		defaultCwd: projectDir,
		workspaceRoots: new Set([projectDir]),
		emitEvent: () => undefined,
	};
	return { listAllSpy, messages, sessionPort, ctx, handlers: createSessionHandlers(ctx) };
}

it("reduces sessions.get + peek + contextWindow + contextUsage from 4 scans to <=1 cold and 0 warm", async () => {
	const { listAllSpy, messages, sessionPort, ctx, handlers } = await setupSessionSwitchHarness();
	const getSession = handlers["sessions.get"];
	const getContextUsage = handlers["sessions.contextUsage"];
	if (!getSession || !getContextUsage) throw new Error("Expected session handlers");

	const coldStart = performance.now();
	const detail = (await getSession("sess-1")) as { meta: { title: string }; messages: unknown[] };
	await messages.peekSessionMessages("sess-1");
	await resolvePersistedSessionContextWindow(ctx, "sess-1");
	await resolveSessionContextUsage(sessionPort, "sess-1", () =>
		resolvePersistedSessionContextWindow(ctx, "sess-1"),
	);
	const coldMs = performance.now() - coldStart;

	expect(detail.meta.title).toBe("Perf Session");
	expect(detail.messages.length).toBe(1);
	expect(listAllSpy).toHaveBeenCalledTimes(1);

	const warmStart = performance.now();
	await getSession("sess-1");
	await messages.peekSessionMessages("sess-1");
	await resolvePersistedSessionContextWindow(ctx, "sess-1");
	await getContextUsage("sess-1");
	const warmMs = performance.now() - warmStart;

	expect(listAllSpy).toHaveBeenCalledTimes(1);
	console.info(
		`[perf-bench] sessions.get+peek+ctxWindow+ctxUsage: cold=${coldMs.toFixed(2)}ms (1 scan) -> warm=${warmMs.toFixed(2)}ms (0 scans)`,
	);
});

it("coalesces 4 concurrent listAllSessions() calls into 1 engine.listAll() scan", async () => {
	const agentDir = await makeTempDir("drone-perf-coalesce-");
	const projectDir = await makeTempDir("drone-perf-coalesce-proj-");
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const listAllSpy = vi.fn(async () => {
		await new Promise((r) => setTimeout(r, 15));
		return [makeSessionRow(agentDir, projectDir, "s-1", "Concurrent")];
	});
	const lifecycle = new SessionLifecycleService(
		fakeRegistry() as never,
		{ listAll: listAllSpy } as unknown as SessionEngine,
		projectDir,
	);
	const results = await Promise.all([
		lifecycle.listAll(),
		lifecycle.listAll(),
		lifecycle.listAll(),
		lifecycle.listAll(),
	]);
	expect(listAllSpy).toHaveBeenCalledTimes(1);
	for (const list of results) expect(list.map((m) => m.sessionId)).toEqual(["s-1"]);
});

it("immediately invalidates session list cache on create, rename, archive, and delete mutations", async () => {
	const agentDir = await makeTempDir("drone-perf-mut-");
	const projectDir = await makeTempDir("drone-perf-mut-proj-");
	process.env.PI_CODING_AGENT_DIR = agentDir;

	let rows = [makeSessionRow(agentDir, projectDir, "s-1", "Initial")];
	const archived = new Set<string>();
	const listAllSpy = vi.fn(async () => rows.map((r) => ({ ...r })));
	const lifecycle = new SessionLifecycleService(
		fakeRegistry() as never,
		{ listAll: listAllSpy } as unknown as SessionEngine,
		projectDir,
		(id) => archived.has(id),
	);

	expect((await lifecycle.findSessionMeta("s-1"))?.name).toBe("Initial");
	rows = [...rows, makeSessionRow(agentDir, projectDir, "s-2", "Created")];
	lifecycle.invalidateListCache();
	expect((await lifecycle.findSessionMeta("s-2"))?.name).toBe("Created");

	rows = rows.map((r) => (r.id === "s-1" ? { ...r, name: "Renamed" } : r));
	lifecycle.invalidateListCache();
	expect((await lifecycle.findSessionMeta("s-1"))?.name).toBe("Renamed");

	archived.add("s-1");
	lifecycle.invalidateListCache();
	expect((await lifecycle.findSessionMeta("s-1"))?.archived).toBe(true);

	rows = rows.filter((r) => r.id !== "s-2");
	lifecycle.invalidateListCache();
	expect(await lifecycle.findSessionMeta("s-2")).toBeUndefined();
	expect(listAllSpy).toHaveBeenCalledTimes(5);
});

async function setupSlashCommandHarness() {
	const agentDir = await makeTempDir("drone-perf-slash-agent-");
	const projectDir = await makeTempDir("drone-perf-slash-proj-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	await mkdir(join(agentDir, "skills"), { recursive: true });
	await mkdir(join(projectDir, ".agents", "skills"), { recursive: true });

	let loadCount = 0;
	const projectLoader = {
		load: vi.fn(async () => {
			loadCount += 1;
			await new Promise((r) => setTimeout(r, 8));
			return {
				resourceLoader: {
					getPrompts: () => ({ prompts: [] }),
					getSkills: () => ({
						skills: [
							{
								name: `skill-v${loadCount}`,
								description: "demo",
								filePath: join(agentDir, "skills", `skill-v${loadCount}`, "SKILL.md"),
								sourceInfo: { scope: "user", source: "user" },
								disableModelInvocation: false,
							},
						],
						diagnostics: [],
					}),
					getExtensions: () => ({ extensions: [], errors: [] }),
				},
			};
		}),
		ensureTrust: vi.fn(async () => true),
	};
	const resources = new SessionResourceService({
		options: { defaultCwd: projectDir },
		registry: fakeRegistry() as never,
		sessionEngine: {} as never,
		projectLoader: projectLoader as never,
		requireSession: () => {
			throw new Error("unused");
		},
		log: { info: () => undefined, warn: () => undefined },
	});
	return { projectDir, projectLoader, resources };
}

it("caches listSlashCommandsForCwd by cwd + mtime and refreshes on file change or reloadMcpSessions", async () => {
	const { projectDir, projectLoader, resources } = await setupSlashCommandHarness();

	const coldStart = performance.now();
	const [first, concurrent] = await Promise.all([
		resources.listSlashCommandsForCwd(projectDir),
		resources.listSlashCommandsForCwd(projectDir),
	]);
	const coldMs = performance.now() - coldStart;
	expect(projectLoader.load).toHaveBeenCalledTimes(1);
	expect(first.some((c) => c.name === "skill:skill-v1")).toBe(true);
	expect(concurrent.some((c) => c.name === "skill:skill-v1")).toBe(true);

	const warmStart = performance.now();
	const warm = await resources.listSlashCommandsForCwd(projectDir);
	const warmMs = performance.now() - warmStart;
	expect(projectLoader.load).toHaveBeenCalledTimes(1);
	expect(warm.some((c) => c.name === "skill:skill-v1")).toBe(true);
	console.info(
		`[perf-bench] listSlashCommandsForCwd: cold=${coldMs.toFixed(2)}ms (1 load) -> warm=${warmMs.toFixed(2)}ms (0 loads)`,
	);

	await mkdir(join(projectDir, ".agents", "skills", "new-skill"), { recursive: true });
	await writeFile(join(projectDir, ".agents", "skills", "new-skill", "SKILL.md"), "# New Skill\n", "utf8");
	expect((await resources.listSlashCommandsForCwd(projectDir)).some((c) => c.name === "skill:skill-v2")).toBe(
		true,
	);
	expect(projectLoader.load).toHaveBeenCalledTimes(2);

	await resources.reloadMcpSessions(projectDir);
	expect((await resources.listSlashCommandsForCwd(projectDir)).some((c) => c.name === "skill:skill-v3")).toBe(
		true,
	);
	expect(projectLoader.load).toHaveBeenCalledTimes(3);
});

it("caches SettingsService.listProviders locally and invalidates on credential mutation", async () => {
	const agentDir = await makeTempDir("drone-perf-providers-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const refreshSpy = vi.fn(async () => {
		await new Promise((r) => setTimeout(r, 8));
		return { aborted: false };
	});
	const fakeRuntime = {
		refresh: refreshSpy,
		getProviders: () => [{ id: "openai", name: "OpenAI", auth: {} }],
		getProviderAuthStatus: () => ({ configured: true, source: "auth.json", label: "API key" }),
		getModels: () => [{ id: "gpt-5", name: "GPT-5", contextWindow: 128_000, input: ["text"] }],
		getModel: () => undefined,
		logout: vi.fn(async () => undefined),
	} as unknown as ModelRuntime;
	const settings = new SettingsService(
		async () => fakeRuntime,
		async () => ({ account: null }),
		() => false,
	);

	const coldStart = performance.now();
	await Promise.all([settings.listProviders(), settings.listProviders()]);
	const coldMs = performance.now() - coldStart;
	expect(refreshSpy).toHaveBeenCalledTimes(1);

	const warmStart = performance.now();
	await settings.listProviders();
	const warmMs = performance.now() - warmStart;
	expect(refreshSpy).toHaveBeenCalledTimes(1);
	console.info(
		`[perf-bench] settings.listProviders: cold=${coldMs.toFixed(2)}ms (1 refresh) -> warm=${warmMs.toFixed(2)}ms (0 refreshes)`,
	);

	await settings.saveApiKey("openai", "sk-test-123456");
	await settings.listProviders();
	expect(refreshSpy).toHaveBeenCalledTimes(3);
});
