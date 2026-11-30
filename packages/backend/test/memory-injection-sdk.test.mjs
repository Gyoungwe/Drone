import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { memoryLedger } from "../src/memory/ledger";
import { MemoryStore } from "../src/memory/store";
import { SessionService } from "../src/session-service";

// T661 acceptance 7: the main session's system prompt carries the project index and the main bot's
// global index as two separately labelled sections (project ≤150 lines, global ≤50), same-name
// entries in both layers both appear, untrusted projects get no global section, and the bytes are
// stable while the memory does not change.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function host({ trusted = true } = {}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-mem-inject-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "mem-inject-offline", models: [{ id: "m" }] });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const memory = new MemoryStore(join(agentDir, "memory", "memory.db"));
	if (!trusted) {
		// A trust-requiring project resource with no trust UI attached → the project stays untrusted.
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await writeFile(join(cwd, ".pi", "settings.json"), "{}\n");
	}
	const backend = new SessionService({
		projectTrust: !trusted,
		memory,
		desktopIntegration: { appendSystemPrompt: [], additionalSkillPaths: [] },
	});
	backend.modelRuntime = modelRuntime;
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		memory.close();
		await rm(root, { recursive: true, force: true });
	});
	const open = async () => {
		const meta = await backend.createSession({ cwd, provider: faux.provider.id, modelId: "m" });
		return backend.registry.get(meta.sessionId).session;
	};
	return { cwd, memory, ledger: memoryLedger(memory), open };
}

const entry = (name) => ({ name, description: `about ${name}`, type: "feedback", body: name });
const section = (prompt, heading) => {
	const start = prompt.indexOf(heading);
	if (start < 0) return [];
	const rest = prompt.slice(start).split("\n").slice(1);
	const end = rest.findIndex((line) => !line.startsWith("- ") && !line.startsWith("…"));
	return rest.slice(0, end < 0 ? rest.length : end);
};

it("injects two labelled indexes, capped at 150 project and 50 global lines, stable bytes", async () => {
	const { cwd, ledger, open } = await host();
	for (let i = 0; i < 160; i++)
		ledger.saveFile("user", "project", cwd, entry(`p${String(i).padStart(3, "0")}`));
	for (let i = 0; i < 60; i++)
		ledger.saveFile("bot:main", "global", null, entry(`g${String(i).padStart(3, "0")}`));
	ledger.saveFile("user", "project", cwd, entry("aaa-shared"));
	ledger.saveFile("user", "global", null, entry("aaa-shared"));
	ledger.saveFile("bot:literature", "global", null, entry("only-literature"));
	const first = (await open()).systemPrompt;
	const project = section(first, "项目记忆索引");
	const global = section(first, "全局记忆索引");
	expect(project.filter((line) => line.startsWith("- "))).toHaveLength(150);
	expect(project.at(-1)).toBe("…另有 11 条");
	expect(global.filter((line) => line.startsWith("- "))).toHaveLength(50);
	expect(global.at(-1)).toBe("…另有 11 条");
	expect(first.indexOf("项目记忆索引")).toBeLessThan(first.indexOf("全局记忆索引"));
	expect(project.some((line) => line.startsWith("- [aaa-shared]"))).toBe(true);
	expect(global.some((line) => line.startsWith("- [aaa-shared]") && line.includes("[user]"))).toBe(true);
	expect(first).not.toContain("only-literature");
	const second = (await open()).systemPrompt;
	expect(second).toBe(first);
});

it("adds no global section in an untrusted project (same as before)", async () => {
	const { ledger, open } = await host({ trusted: false });
	ledger.saveFile("bot:main", "global", null, entry("偏好"));
	const session = await open();
	expect(session.settingsManager.isProjectTrusted()).toBe(false);
	const prompt = session.systemPrompt;
	expect(prompt).not.toContain("全局记忆索引");
	expect(prompt).not.toContain("偏好");
});
