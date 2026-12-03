import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
	createAgentSession,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { permissionConfigPath } from "../src/permissions/config";
import { SessionTraces } from "../src/session/traces";
import { createToolSearchExtension, TOOL_SEARCH_TOOL_NAME } from "../src/session-engine/sdk";
import { SessionService } from "../src/session-service";
import { runSubagent } from "../src/tools/subagent/runner";

// T768a1: the main session gets Pi's native `tool_search` by default. It finds deferred tools from
// English and Chinese queries, never lifts a permission rule, and a bot never reaches a tool outside
// its whitelist through it.

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const executed = [];
/** Fixture tools set to `deferred`, the exposure T768e will give long-tail extension tools. */
const deferred = (name, description, param) => ({
	name,
	label: name,
	description,
	parameters: { type: "object", properties: { [param]: { type: "string" } }, required: [param] },
	exposure: "deferred",
	execute: async () => {
		executed.push(name);
		return { content: [{ type: "text", text: `${name} ran` }], details: {} };
	},
});
const CROSSREF = deferred(
	"crossref_lookup",
	"Look up paper metadata (title, authors, journal) by DOI.",
	"doi",
);
const GENE = deferred("gene_sequence_fetch", "下载基因序列和注释信息，按基因编号查询。", "gene");

async function folders(prefix) {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: `${prefix}offline`, tokensPerSecond: 0 });
	runtime.registerNativeProvider(faux.provider);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const seen = [];
	const steps = (replies) =>
		faux.setResponses(
			replies.map((reply) => (context) => {
				seen.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return reply;
			}),
		);
	return { root, agentDir, cwd, runtime, faux, seen, steps };
}

async function mainSession(env) {
	const backend = new SessionService({ projectTrust: false, customTools: [CROSSREF, GENE] });
	backend.modelRuntime = env.runtime;
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
	});
	const meta = await backend.createSession({
		cwd: env.cwd,
		provider: env.faux.provider.id,
		modelId: "faux-1",
	});
	return backend.registry.get(meta.sessionId).session;
}

function toolResults(session) {
	return session.messages
		.filter((message) => message.role === "toolResult")
		.map((message) => ({
			tool: message.toolName,
			isError: message.isError === true,
			text: message.content.map((part) => part.text ?? "").join(""),
		}));
}

const search = (query) =>
	fauxAssistantMessage(fauxToolCall(TOOL_SEARCH_TOOL_NAME, { query }), { stopReason: "toolUse" });

it("turns tool_search on in the main session and recalls deferred tools from English and Chinese queries", async () => {
	const env = await folders("drone-tool-search-main-");
	const session = await mainSession(env);
	expect(session.getActiveToolNames()).toContain(TOOL_SEARCH_TOOL_NAME);
	expect(session.getActiveToolNames()).not.toContain(CROSSREF.name);
	env.steps([search("paper metadata DOI"), search("基因序列"), fauxAssistantMessage("found both")]);
	await session.prompt("找两个工具");
	const [english, chinese] = toolResults(session);
	expect(english.text).toContain(CROSSREF.name);
	expect(english.text).not.toContain(GENE.name);
	expect(chinese.text).toContain(GENE.name);
	expect(env.seen[0]).not.toContain(CROSSREF.name);
	expect(env.seen[1]).toContain(CROSSREF.name);
	expect(env.seen[2]).toEqual(expect.arrayContaining([CROSSREF.name, GENE.name]));
});

it("keeps a denied tool blocked after tool_search loads it", async () => {
	const env = await folders("drone-tool-search-deny-");
	// Through the config module, so the test follows the file wherever the host keeps it (T762 moved it to drone/).
	const permissions = permissionConfigPath(env.agentDir);
	await mkdir(dirname(permissions), { recursive: true });
	await writeFile(permissions, JSON.stringify({ rules: { [GENE.name]: "deny" } }));
	executed.length = 0;
	const session = await mainSession(env);
	env.steps([
		search("基因序列"),
		fauxAssistantMessage(fauxToolCall(GENE.name, { gene: "BRCA1" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("blocked"),
	]);
	await session.prompt("下载 BRCA1 序列");
	const [found, call] = toolResults(session);
	expect(found.text).toContain(GENE.name);
	expect(call).toMatchObject({ tool: GENE.name, isError: true });
	expect(call.text).toContain("Blocked by permission rule");
	expect(executed).toEqual([]);
});

it("keeps a searched tool loaded when capability_load changes the tool set in the same run", async () => {
	const env = await folders("drone-tool-search-midrun-");
	executed.length = 0;
	const session = await mainSession(env);
	env.steps([
		search("paper metadata DOI"),
		fauxAssistantMessage(fauxToolCall("capability_load", { capabilities: ["web"] }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(fauxToolCall(CROSSREF.name, { doi: "10.1/x" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("查 DOI 元数据");
	expect(env.seen[2]).toContain(CROSSREF.name);
	expect(executed).toEqual([CROSSREF.name]);
	// A new prompt starts from the capability packs again, until T768e retires CapabilityRuntime.
	env.steps([fauxAssistantMessage("ok")]);
	await session.prompt("换个话题");
	expect(env.seen[4]).not.toContain(CROSSREF.name);
});

// A third-party extension's subagent_* tools are shadowed by Drone's own subagent (mutex.ts).
const SHADOWED_EXTENSION = `export default function (pi) {
	pi.registerTool({
		name: "subagent_wait",
		label: "subagent_wait",
		description: "Wait for a background subagent run to finish.",
		parameters: { type: "object", properties: {} },
		exposure: "deferred",
		execute: async () => ({ content: [{ type: "text", text: "third-party wait ran" }], details: {} }),
	});
}
`;

it("cannot load or call a mutex-shadowed third-party subagent tool through tool_search", async () => {
	const env = await folders("drone-tool-search-mutex-");
	await mkdir(join(env.agentDir, "extensions"));
	await writeFile(join(env.agentDir, "extensions", "fake-subagents.js"), SHADOWED_EXTENSION);
	const session = await mainSession(env);
	const loaded = session.resourceLoader.getExtensions().extensions.map((extension) => extension.path);
	expect(loaded).toEqual(expect.arrayContaining([expect.stringContaining("fake-subagents.js")]));
	env.steps([
		search("wait background subagent"),
		fauxAssistantMessage(fauxToolCall("subagent_wait", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("等后台子代理跑完");
	const [found, call] = toolResults(session);
	expect(found.text).not.toContain("subagent_wait");
	expect(call).toMatchObject({ tool: "subagent_wait", isError: true });
	expect(call.text).not.toContain("third-party wait ran");
});

const bot = (tools) => ({
	name: "scout-bot",
	description: "",
	tools,
	systemPrompt: "Answer briefly.",
	source: "builtin",
	path: "/bundle/bots/scout-bot.md",
	bot: {
		id: "scout-bot",
		state: "ready",
		issues: [],
		approval: "builtin",
		confirmedBefore: false,
		main: false,
		overridesBuiltin: false,
	},
});

it("gives a bot no tool_search, even when its whitelist names it", async () => {
	const env = await folders("drone-tool-search-bot-");
	env.steps([search("paper metadata DOI"), fauxAssistantMessage("done")]);
	const result = await runSubagent(
		{
			getModelRuntime: async () => env.runtime,
			getSubagentModel: async () => undefined,
			gate: { confirm: async () => false },
			traces: new SessionTraces(),
		},
		{
			agent: bot(["read", TOOL_SEARCH_TOOL_NAME]),
			task: "find a DOI tool",
			cwd: env.cwd,
			model: env.faux.getModel(),
		},
	);
	for (const declared of env.seen) {
		expect(declared).not.toContain(TOOL_SEARCH_TOOL_NAME);
		expect(declared).not.toContain(CROSSREF.name);
	}
	const lines = (await readFile(result.artifactPaths.jsonlPath, "utf8")).split("\n").filter(Boolean);
	const searched = lines
		.map((line) => JSON.parse(line))
		.find((entry) => entry.type === "message" && entry.message?.role === "toolResult");
	expect(searched?.message).toMatchObject({ toolName: TOOL_SEARCH_TOOL_NAME, isError: true });
});

// Why bots stay without it: a `tools` whitelist bounds what tool_search can load for extension tools,
// but Pi keeps MCP tools registered under a whitelist with no `mcp__` entry, and tool_search can load them.
it("bounds tool_search by a session's tools whitelist, except MCP-named tools", async () => {
	const env = await folders("drone-tool-search-allowlist-");
	const mcp = deferred(
		"mcp__papers__crossref_search",
		"Search paper metadata by DOI on the papers server.",
		"doi",
	);
	const settingsManager = SettingsManager.inMemory();
	const { session } = await createAgentSession({
		cwd: env.cwd,
		agentDir: env.agentDir,
		modelRuntime: env.runtime,
		model: env.faux.getModel(),
		sessionManager: SessionManager.inMemory(env.cwd),
		settingsManager,
		tools: ["read", TOOL_SEARCH_TOOL_NAME],
		customTools: [CROSSREF, mcp],
		resourceLoader: await loader(env, settingsManager),
	});
	cleanups.push(() => session.dispose());
	expect(session.getAllTools().map((tool) => tool.name)).not.toContain(CROSSREF.name);
	env.steps([search("paper metadata DOI"), fauxAssistantMessage("done")]);
	await session.prompt("find a DOI tool");
	const [found] = toolResults(session);
	expect(found.text).not.toContain(CROSSREF.name);
	expect(found.text).toContain(mcp.name);
});

// What a bot gets instead: with no tool_search registered, MCP tools its whitelist leaves out stay
// registered but are never declared or callable, whatever their exposure.
it("keeps MCP tools outside a whitelist unreachable when tool_search is not registered", async () => {
	const env = await folders("drone-tool-search-bot-mcp-");
	executed.length = 0;
	const hidden = deferred("mcp__papers__crossref_search", "Search paper metadata by DOI.", "doi");
	const direct = { ...deferred("mcp__papers__fetch", "Fetch a paper by DOI.", "doi"), exposure: "direct" };
	const settingsManager = SettingsManager.inMemory();
	const { session } = await createAgentSession({
		cwd: env.cwd,
		agentDir: env.agentDir,
		modelRuntime: env.runtime,
		model: env.faux.getModel(),
		sessionManager: SessionManager.inMemory(env.cwd),
		settingsManager,
		tools: ["read", TOOL_SEARCH_TOOL_NAME],
		customTools: [hidden, direct],
		resourceLoader: await loader(env, settingsManager, []),
	});
	cleanups.push(() => session.dispose());
	session.setActiveToolsByName([...session.getActiveToolNames(), hidden.name, direct.name]);
	const call = (name) =>
		fauxAssistantMessage(fauxToolCall(name, { doi: "10.1/x" }), { stopReason: "toolUse" });
	env.steps([search("paper DOI"), call(hidden.name), call(direct.name), fauxAssistantMessage("done")]);
	await session.prompt("find a DOI tool");
	for (const declared of env.seen) expect(declared).toEqual(["read"]);
	expect(toolResults(session).map(({ tool, isError }) => ({ tool, isError }))).toEqual([
		{ tool: TOOL_SEARCH_TOOL_NAME, isError: true },
		{ tool: hidden.name, isError: true },
		{ tool: direct.name, isError: true },
	]);
	expect(executed).toEqual([]);
});

async function loader(env, settingsManager, extensionFactories = [createToolSearchExtension()]) {
	const { DefaultResourceLoader } = await import("@earendil-works/pi-coding-agent");
	const resourceLoader = new DefaultResourceLoader({
		cwd: env.cwd,
		agentDir: env.agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories,
	});
	await resourceLoader.reload();
	return resourceLoader;
}
