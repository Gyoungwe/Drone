import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { droneAntigravityDirs } from "../session-engine/antigravity-cli-login";
import type { SessionEngine } from "../session-engine/engine";
import type { ModelRuntime } from "../session-engine/sdk";
import { LoginService } from "../settings/login";
import { SettingsService } from "../settings/settings";
import { SessionLifecycleService } from "./session-lifecycle";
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

function makeSessionRow(cwd: string, id: string, path: string) {
	return {
		id,
		path,
		cwd,
		name: "Demo",
		messageCount: 1,
		created: new Date("2026-12-16T00:00:00.000Z"),
		modified: new Date("2026-12-16T00:00:01.000Z"),
	};
}

it("refreshes SessionListCache on in-place .jsonl append and never negatively caches scan errors", async () => {
	const agentDir = await makeTempDir("drone-inv-sess-agent-");
	const projectDir = await makeTempDir("drone-inv-sess-proj-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const sessionFile = join(agentDir, "sessions", "proj", "sess-1.jsonl");
	await mkdir(join(agentDir, "sessions", "proj"), { recursive: true });
	await writeFile(sessionFile, '{"type":"session","version":3,"id":"sess-1"}\n', "utf8");

	const listAllSpy = vi.fn(async () => [makeSessionRow(projectDir, "sess-1", sessionFile)]);
	const lifecycle = new SessionLifecycleService(
		fakeRegistry() as never,
		{ listAll: listAllSpy } as unknown as SessionEngine,
		projectDir,
	);
	await lifecycle.listAll();
	expect(listAllSpy).toHaveBeenCalledTimes(1);

	await appendFile(sessionFile, '{"type":"session_info","name":"Appended"}\n', "utf8");
	await lifecycle.listAll();
	expect(listAllSpy).toHaveBeenCalledTimes(2);

	const flaky = vi
		.fn<() => Promise<ReturnType<typeof makeSessionRow>[]>>()
		.mockRejectedValueOnce(new Error("transient io"))
		.mockResolvedValueOnce([makeSessionRow(projectDir, "sess-1", sessionFile)]);
	const flakyLifecycle = new SessionLifecycleService(
		fakeRegistry() as never,
		{ listAll: flaky } as unknown as SessionEngine,
		projectDir,
	);
	await expect(flakyLifecycle.listAll()).rejects.toThrow("transient io");
	expect((await flakyLifecycle.listAll()).map((m) => m.sessionId)).toEqual(["sess-1"]);
});

it("invalidates SlashCommandCwdCache on root trust.json, mcp.json, and in-place prompt edits", async () => {
	const agentDir = await makeTempDir("drone-inv-slash-agent-");
	const projectDir = await makeTempDir("drone-inv-slash-proj-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	await mkdir(join(projectDir, ".pi", "prompts"), { recursive: true });
	const promptFile = join(projectDir, ".pi", "prompts", "review.md");
	await writeFile(promptFile, "# v1\n", "utf8");

	const projectLoader = {
		load: vi.fn(async () => ({
			resourceLoader: {
				getPrompts: () => ({ prompts: [] }),
				getSkills: () => ({ skills: [], diagnostics: [] }),
				getExtensions: () => ({ extensions: [], errors: [] }),
			},
		})),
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

	await resources.listSlashCommandsForCwd(projectDir);
	await writeFile(join(agentDir, "trust.json"), JSON.stringify({ [projectDir]: true }), "utf8");
	await resources.listSlashCommandsForCwd(projectDir);
	await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }), "utf8");
	await resources.listSlashCommandsForCwd(projectDir);
	await writeFile(promptFile, "# v2 updated description\n", "utf8");
	await resources.listSlashCommandsForCwd(projectDir);
	expect(projectLoader.load).toHaveBeenCalledTimes(4);
});

it("invalidates ProviderCatalogCache on OAuth LoginService settlement and Drone Antigravity token writes", async () => {
	const agentDir = await makeTempDir("drone-inv-oauth-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let loggedIn = false;
	const provider = { id: "openai-codex", name: "Codex", auth: { oauth: { loginLabel: "OAuth" } } };
	const fakeRuntime = {
		refresh: vi.fn(async () => ({ aborted: false })),
		getProviders: () => [provider],
		getProvider: () => provider,
		getProviderAuthStatus: () => ({ configured: loggedIn, source: loggedIn ? "oauth" : undefined }),
		getModels: () => [],
		getModel: () => undefined,
		login: vi.fn(async () => {
			loggedIn = true;
		}),
	} as unknown as ModelRuntime;
	const settings = new SettingsService(
		async () => fakeRuntime,
		async () => ({ account: null }),
		() => false,
	);
	const login = new LoginService({
		getRuntime: async () => fakeRuntime,
		send: () => undefined,
		onLoginSettled: () => settings.invalidateCatalogCache(),
	});
	expect((await settings.listProviders())[0]?.configured).toBe(false);
	await login.startLogin("login-1", "openai-codex");
	expect((await settings.listProviders())[0]?.configured).toBe(true);

	const { appDataDir } = droneAntigravityDirs(agentDir);
	await mkdir(appDataDir, { recursive: true });
	await writeFile(join(appDataDir, "antigravity-oauth-token"), '{"access":"ok"}', "utf8");
	await settings.listProviders();
	expect(fakeRuntime.refresh).toHaveBeenCalledTimes(3);
});
