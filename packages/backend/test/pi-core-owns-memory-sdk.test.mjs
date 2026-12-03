import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryStore } from "../src/memory/store";
import { memoryDir, writeMemoryEntry } from "../src/project/project-memory";
import { SessionService } from "../src/session-service";
import { manifestFor } from "./fixtures/bundled-bots";

// T750 review. With pi-core bundled, file memory and the task list belong to it (owner's decision:
// memory comes from the extension). Pi lets SDK custom tools replace same-named extension tools
// (see memory-save-shadow-sdk.test.mjs), so the host must not register its own `memory_save` or
// `todo`, and must not inject the old `.pi/memory` / global indexes next to pi-core's own index:
// otherwise the main session keeps writing and reading the old directory, which the memory page
// (pi-core) no longer shows, and an entry the user deleted there is still in the system prompt.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** Stand-in for the bundled pi-core full entry: its own memory_save / todo, asking who writes. */
const FAKE_PI_CORE = `import { writeFileSync } from "node:fs";
export default function fakePiCore(pi) {
	const marker = process.env.T750_FAKE_PI_CORE_MARKER;
	const tool = (name) => ({
		name,
		label: name,
		description: "fake pi-core " + name,
		parameters: { type: "object", properties: {}, additionalProperties: true },
		execute: async (_id, _params, _signal, _update, ctx) => {
			const answers = [];
			const sessionId = ctx.sessionManager.getSessionId();
			pi.events.emit(
				"pi-core:memory.context",
				Object.freeze({ v: 1, sessionId, cwd: ctx.cwd, reply: (answer) => answers.push(answer) }),
			);
			const identities = await Promise.all(answers);
			writeFileSync(marker + "." + name, JSON.stringify(identities.map((it) => [it?.author, it?.defaultLayer])));
			return { content: [{ type: "text", text: "pi-core " + name }], details: {} };
		},
	});
	pi.registerTool(tool("memory_save"));
	pi.registerTool(tool("todo"));
	pi.registerTool(tool("pi_core_probe"));
}
`;

async function bundledPiCore(root) {
	const modules = join(root, "extensions");
	const pkg = join(modules, "@gyoungwe", "pi-core");
	await mkdir(join(pkg, "dist"), { recursive: true });
	await writeFile(
		join(pkg, "package.json"),
		JSON.stringify({
			name: "@gyoungwe/pi-core",
			version: "1.0.0",
			pi: { extensions: ["./dist/index.mjs", "./dist/index.readonly.mjs"] },
		}),
	);
	await writeFile(join(pkg, "dist", "index.mjs"), FAKE_PI_CORE);
	await writeFile(join(pkg, "dist", "index.readonly.mjs"), "export default function readonly() {}\n");
	return modules;
}

const BOT_DIR = join(import.meta.dirname, "../../desktop/resources/bots");

const legacyEntry = (name) => ({ name, description: `${name} old index`, type: "user", body: "old" });

async function host(bundled = true) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-pi-core-memory-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	const modules = bundled ? await bundledPiCore(root) : join(root, "extensions");
	const unbundled = join(root, "fake-pi-core.mjs");
	if (!bundled) await writeFile(unbundled, FAKE_PI_CORE);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	vi.stubEnv("T750_FAKE_PI_CORE_MARKER", join(root, "pi-core"));
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "pi-core-memory-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const memory = new MemoryStore(join(agentDir, "memory", "memory.db"));
	// Old host-format entries in both layers (pi-core copies them once, then owns its own copy).
	writeMemoryEntry(memoryDir(cwd), legacyEntry("Legacy project"));
	writeMemoryEntry(join(agentDir, "memory", "global"), legacyEntry("Legacy global"));
	const backend = new SessionService({
		projectTrust: false,
		lazyCapabilities: false,
		memory,
		...(bundled ? { bundledBots: { dir: BOT_DIR, digests: manifestFor(BOT_DIR) } } : {}),
		desktopIntegration: {
			appendSystemPrompt: [],
			additionalSkillPaths: [],
			extensionPackageRoots: [modules],
			...(bundled ? {} : { additionalExtensionPaths: [unbundled] }),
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
	return { cwd, marker: join(root, "pi-core"), faux, session: backend.registry.get(meta.sessionId).session };
}

it("runs pi-core's memory_save and todo as the main bot, without the host's old memory indexes", async () => {
	const { cwd, marker, faux, session } = await host();
	expect(session.systemPrompt).not.toContain("Legacy project old index");
	expect(session.systemPrompt).not.toContain("Legacy global old index");
	faux.setResponses([
		fauxAssistantMessage([
			fauxToolCall("memory_save", { type: "feedback", name: "引用格式", body: "用 APA 第七版" }),
			fauxToolCall("todo", { todos: [{ content: "draft", status: "pending" }] }),
		]),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("Remember the citation style");
	await session.waitForIdle();
	// Both calls reached pi-core, which got exactly one identity answer: the main bot, writing to the
	// layer its definition names (`memory: global` in main.md) when the model gives none.
	expect(JSON.parse(await readFile(`${marker}.memory_save`, "utf8"))).toEqual([["bot:main", "global"]]);
	expect(existsSync(`${marker}.todo`)).toBe(true);
	// The host's memory_save did not run: nothing new in the old directory.
	expect(await readFile(join(memoryDir(cwd), "MEMORY.md"), "utf8")).not.toContain("引用格式");
}, 60_000);

it("answers no main identity when pi-core is not bundled (behaviour unchanged)", async () => {
	const { marker, faux, session } = await host(false);
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("pi_core_probe", {})]),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("Probe");
	await session.waitForIdle();
	// An extension the host does not bundle asks, but the main session answers nobody as `bot:main`.
	expect(JSON.parse(await readFile(`${marker}.pi_core_probe`, "utf8"))).toEqual([]);
}, 60_000);
