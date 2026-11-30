import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { BotRuntime } from "../src/bots/runtime";
import { memoryLedger } from "../src/memory/ledger";
import { MemoryStore } from "../src/memory/store";
import { canonicalProjectId } from "../src/project-id";
import { SessionTraces } from "../src/session/traces";
import { BUILTIN_SCOUT } from "../src/tools/subagent/agents";
import { runSubagent } from "../src/tools/subagent/runner";

// T661 acceptance 2 and 9 on the real SDK: a child bot gets its global index and the project index in
// its first-turn context, can use the memory tools although its definition lists only `read`, and what
// it writes carries its own bot id. scout and definitions without a bot identity see exactly what they
// saw before (same system prompt, same tools) even when a memory store is present.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const botMeta = (id, memory) => ({
	id,
	...(memory ? { memory } : {}),
	state: "ready",
	issues: [],
	approval: "builtin",
	confirmedBefore: false,
	main: false,
	overridesBuiltin: false,
});
const literature = {
	name: "literature",
	description: "",
	tools: ["read"],
	systemPrompt: "Answer briefly.",
	source: "builtin",
	path: "/bundle/bots/literature.md",
	bot: botMeta("literature", "global"),
};
const scout = { ...BUILTIN_SCOUT, bot: botMeta("scout", "project") };
const plain = { name: "plain", description: "", tools: ["read"], systemPrompt: "Plain.", source: "builtin" };

async function setup(withMemory = true) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-bot-memory-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "bot-memory-offline", tokensPerSecond: 0 });
	runtime.registerNativeProvider(faux.provider);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
	const store = withMemory ? new MemoryStore(join(agentDir, "memory", "memory.db")) : undefined;
	const bots = new BotRuntime({ agentDir: () => agentDir, memory: () => store });
	cleanups.push(async () => {
		store?.close();
		await rm(root, { recursive: true, force: true });
	});
	const seen = [];
	const capture = (reply) => (context) => {
		seen.push({
			system: getCurrentSystemPrompt(context.messages),
			tools: getCurrentTools(context.messages)
				.map((tool) => tool.name)
				.sort(),
		});
		return reply;
	};
	const run = async (agent, steps) => {
		faux.setResponses(steps.map(capture));
		return runSubagent(
			{
				getModelRuntime: async () => runtime,
				getSubagentModel: async () => undefined,
				gate: { confirm: async () => false },
				traces: new SessionTraces(),
				bots,
			},
			{ agent, task: "work", cwd, projectTrusted: true, model: faux.getModel() },
		);
	};
	return { cwd, store, run, seen };
}

async function toolResults(file) {
	return (await readFile(file, "utf8"))
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type === "message" && entry.message?.role === "toolResult")
		.map(({ message }) => ({ tool: message.toolName, isError: message.isError === true }));
}

it("gives a child bot its indexes and memory tools, and records its own bot id as author", async () => {
	const { cwd, store, run, seen } = await setup();
	const ledger = memoryLedger(store);
	ledger.saveFile("bot:literature", "global", null, {
		name: "常用数据库",
		description: "PubMed 与 bioRxiv",
		type: "feedback",
		body: "x",
	});
	ledger.saveFile("bot:analysis", "global", null, {
		name: "别人的偏好",
		description: "不该出现",
		type: "feedback",
		body: "x",
	});
	ledger.saveFile("bot:analysis", "project", cwd, {
		name: "样本表",
		description: "对照 3 处理 3",
		type: "project",
		body: "x",
	});
	const result = await run(literature, [
		fauxAssistantMessage(
			[
				fauxToolCall("memory_note", { title: "该物种注释用第 110 版", claim: "fact", layer: "project" }),
				fauxToolCall("memory_save", { type: "feedback", name: "检索习惯", body: "先查综述", author: "user" }),
				fauxToolCall("memory_search", { query: "注释" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);
	expect(result.exitCode, result.error).toBe(0);
	const [first] = seen;
	expect(first?.system).toContain("全局记忆索引");
	expect(first?.system).toContain("常用数据库");
	expect(first?.system).not.toContain("别人的偏好");
	expect(first?.system).toContain("项目记忆索引");
	expect(first?.system).toContain("样本表");
	for (const tool of ["memory_get", "memory_note", "memory_save", "memory_search"])
		expect(first?.tools).toContain(tool);
	expect(await toolResults(result.artifactPaths.jsonlPath)).toEqual([
		{ tool: "memory_note", isError: false },
		{ tool: "memory_save", isError: false },
		{ tool: "memory_search", isError: false },
	]);
	const notes = store.list(canonicalProjectId(cwd));
	expect(notes.find((hit) => hit.title === "该物种注释用第 110 版")).toMatchObject({
		author: "bot:literature",
		claim: "fact",
		layer: "project",
	});
	const saved = ledger.listFiles("global", null).find((entry) => entry.name === "检索习惯");
	expect(saved).toMatchObject({ author: "bot:literature", externallyModified: false });
	expect(seen[1]?.system).toBe(first?.system);
});

it.each([
	["scout", scout],
	["a definition without a bot identity", plain],
])("leaves %s exactly as before", async (_label, agent) => {
	const withMemory = await setup(true);
	memoryLedger(withMemory.store).saveFile("user", "global", null, {
		name: "全局偏好",
		description: "d",
		type: "feedback",
		body: "x",
	});
	const without = await setup(false);
	const a = await withMemory.run(agent, [fauxAssistantMessage("ok")]);
	const b = await without.run(agent, [fauxAssistantMessage("ok")]);
	expect(a.exitCode, a.error).toBe(0);
	expect(b.exitCode, b.error).toBe(0);
	expect(withMemory.seen[0]?.tools).toEqual(without.seen[0]?.tools);
	expect(withMemory.seen[0]?.tools.some((name) => name.startsWith("memory_"))).toBe(false);
	expect(withMemory.seen[0]?.system.replaceAll(withMemory.cwd, "<cwd>")).toBe(
		without.seen[0]?.system.replaceAll(without.cwd, "<cwd>"),
	);
});
