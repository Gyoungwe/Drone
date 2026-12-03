import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryStore } from "../src/memory/store";
import { SessionService } from "../src/session-service";

// T669 block 5. The pi-core plugin also registers a tool named `memory_save` (no author, no revision
// log). In a main session the host's own `memory_save` (custom tool, bound to the session's bot
// identity) is the one that runs: Pi 1.1.0 `AgentSession._refreshToolRegistry`
// (pi-coding-agent/dist/core/agent-session.js) lists extension tools first and the host's custom
// tools after them, and writes them into one Map by name, so the host's definition replaces the plugin's.
// This test pins that ordering for an extension the host does not bundle: if the kernel ever let
// an extension's tool win, memory written by the model would lose its author and its undo history
// without any other test noticing. A bundled pi-core 1.x owns memory_save instead and the host then
// registers none (pi-core-owns-memory-sdk.test.mjs).

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** Stand-in for pi-core's extension: registers its own `memory_save` and a probe tool. */
const FAKE_PLUGIN = `import { writeFileSync } from "node:fs";
export default function fakePlugin(pi) {
	const marker = process.env.T669_FAKE_PLUGIN_MARKER;
	writeFileSync(marker + ".loaded", "loaded");
	const tool = (name) => ({
		name,
		label: name,
		description: "fake plugin " + name,
		parameters: { type: "object", properties: {}, additionalProperties: true },
		execute: async () => {
			writeFileSync(marker + "." + name, "ran");
			return { content: [{ type: "text", text: "plugin " + name }], details: {} };
		},
	});
	pi.registerTool(tool("memory_save"));
	pi.registerTool(tool("fake_plugin_probe"));
}
`;

async function host(lazyCapabilities) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-memory-shadow-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	const plugin = join(root, "fake-pi-core.mjs");
	await writeFile(plugin, FAKE_PLUGIN);
	const marker = join(root, "plugin");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	vi.stubEnv("T669_FAKE_PLUGIN_MARKER", marker);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "memory-shadow-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const memory = new MemoryStore(join(agentDir, "memory", "memory.db"));
	const backend = new SessionService({
		projectTrust: false,
		lazyCapabilities,
		memory,
		desktopIntegration: {
			appendSystemPrompt: [],
			additionalSkillPaths: [],
			additionalExtensionPaths: [plugin],
		},
	});
	backend.modelRuntime = modelRuntime;
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		memory.close();
		await rm(root, { recursive: true, force: true });
	});
	const meta = await backend.createSession({ cwd, provider: faux.provider.id, modelId: faux.getModel().id });
	return { cwd, marker, faux, session: backend.registry.get(meta.sessionId).session };
}

// Capability routing off: every registered tool is active, so the probe proves the plugin's tools
// are callable. Routing on (the desktop default): only always-on tools such as memory_save are active.
it.each([
	{ lazyCapabilities: false, probeRuns: true },
	{ lazyCapabilities: true, probeRuns: false },
])(
	"runs the host's memory_save, not a plugin's same-name tool (%o)",
	async ({ lazyCapabilities, probeRuns }) => {
		const { cwd, marker, faux, session } = await host(lazyCapabilities);
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("fake_plugin_probe", {}),
				fauxToolCall("memory_save", { type: "feedback", name: "引用格式", body: "用 APA 第七版" }),
			]),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("Remember the citation style");
		await session.waitForIdle();
		// The plugin really loaded (and, with routing off, its other tool ran).
		expect(existsSync(`${marker}.loaded`)).toBe(true);
		expect(existsSync(`${marker}.fake_plugin_probe`)).toBe(probeRuns);
		// …but its memory_save never did; the host's one wrote the entry with the session's author.
		expect(existsSync(`${marker}.memory_save`)).toBe(false);
		const result = session.messages.find((m) => m.role === "toolResult" && m.toolName === "memory_save");
		expect(result?.isError, JSON.stringify(result?.content)).toBe(false);
		expect(JSON.stringify(result?.content)).toContain("已记住：引用格式");
		const dir = join(cwd, ".pi", "memory");
		const files = (await readdir(dir)).filter((file) => file !== "MEMORY.md");
		expect(files).toHaveLength(1);
		expect(await readFile(join(dir, files[0]), "utf8")).toContain("author: bot:main");
	},
	60_000,
);
