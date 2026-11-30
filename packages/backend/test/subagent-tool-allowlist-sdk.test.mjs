import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { childToolAllowlist } from "../src/bots/dispatch";
import { PluginRuntimeBridge } from "../src/plugins/coordinator";
import { createProcessPluginRuntime } from "../src/plugins/process-runtime";
import { getPluginSessionCaller } from "../src/plugins/session-caller";
import { SessionRegistry } from "../src/session/registry";
import { SessionTraces } from "../src/session/traces";
import { runSubagent } from "../src/tools/subagent/runner";

// T657 step 0: what does a definition's `tools:` list do to managed native package tools and to
// the host tools the runner always passes as customTools (set_status, contact_supervisor)?
// SDK 1.1.0 `AgentSession._refreshToolRegistry` filters extension tools and customTools through
// `_isAllowedTool` (dist/core/agent-session.js:2927-2942, :1237-1243), so both would be
// absent unless listed. The runner therefore always adds the two host tools (childToolAllowlist).

const OWNER = `export default async({capabilities}) => ({
 operations:{},
 async dispose(){},
 createNativeSession(){return {
  toolEffects:{probe_tool:"read"},
  async dispose(){},
  extension(pi){pi.registerTool({
   name:"probe_tool",label:"Probe",description:"Record that the package received a call",
   parameters:{type:"object",properties:{}},
   async execute(){
    await capabilities.call("record",{called:true});
    return {content:[{type:"text",text:"probe ran"}]};
   }
  });}
 };}
});`;

function bridgeFor(source, sessions, records) {
	const runtimeDirectory = resolve(
		import.meta.dirname,
		`../../desktop/plugin-runtime/${process.platform}-${process.arch}`,
	);
	return new PluginRuntimeBridge({
		source: () => source,
		enabled: () => true,
		approve: async () => true,
		factory: () => createProcessPluginRuntime({ ...source, runtimeDirectory }),
		getSessionContext: (id) => getPluginSessionCaller(sessions, id),
		capabilities: () => ({
			resources: [],
			handlers: {
				record: {
					effect: "read",
					inputSchema: { type: "object" },
					resultSchema: { type: "null" },
					execute: async (input) => {
						records.push(input);
						return null;
					},
				},
			},
		}),
	});
}

async function setup() {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "drone-allowlist-sdk-")));
	const agentDir = join(cwd, "agent");
	await mkdir(agentDir);
	const source = {
		pluginId: "allowlist-probe",
		packageRoot: cwd,
		entrypoint: join(cwd, "owner.mjs"),
		nativeEntrypoint: join(cwd, "native.mjs"),
	};
	await writeFile(source.entrypoint, OWNER);
	await writeFile(source.nativeEntrypoint, 'throw new Error("Only the managed entry may load");');
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "allowlist-offline", tokensPerSecond: 0 });
	runtime.registerNativeProvider(faux.provider);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
	const sessions = new SessionRegistry();
	const records = [];
	const bridge = bridgeFor(source, sessions, records);
	const owner = { id: 1, isDestroyed: () => false };
	const integration = {
		manages: (path) => path === source.nativeEntrypoint,
		childExtensionPaths: () => [source.nativeEntrypoint],
		begin: (facts) =>
			bridge.beginNative(
				owner,
				(path) => (path === source.nativeEntrypoint ? source.pluginId : undefined),
				facts,
			),
	};
	onTestFinished(async () => {
		await bridge.close();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	const deps = {
		getModelRuntime: async () => runtime,
		getSubagentModel: async () => undefined,
		gate: { confirm: async () => true },
		traces: new SessionTraces(),
		nativeChildren: () => ({
			integration,
			register: (entry) => {
				sessions.add(entry);
				return () => sessions.delete(entry.session.sessionId);
			},
		}),
	};
	return { cwd, faux, deps, records };
}

async function toolResults(file) {
	const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
	return lines
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type === "message" && entry.message?.role === "toolResult")
		.map(({ message }) => ({
			tool: message.toolName,
			isError: message.isError === true,
			text: (message.content ?? []).map((block) => block.text ?? "").join(""),
		}));
}

async function run(state, tools, calls) {
	state.faux.setResponses([
		...calls.map((call) => fauxAssistantMessage(fauxToolCall(call.name, call.args))),
		fauxAssistantMessage("Done."),
	]);
	const result = await runSubagent(state.deps, {
		cwd: state.cwd,
		projectTrusted: true,
		model: state.faux.getModel(),
		agent: { name: "allowlist-reader", description: "probe", tools, systemPrompt: "Probe.", source: "user" },
		task: "Probe the tools.",
	});
	expect(result.exitCode, result.error).toBe(0);
	return toolResults(result.artifactPaths.jsonlPath);
}

it("(a) hides an unlisted managed native package tool and the package never receives the call", async () => {
	const state = await setup();
	const results = await run(state, ["read"], [{ name: "probe_tool", args: {} }]);
	expect(results).toEqual([{ tool: "probe_tool", isError: true, text: "Tool probe_tool not found" }]);
	expect(state.records).toEqual([]);
	// Positive control: listing the tool makes the same package tool reachable.
	const listed = await run(state, ["read", "probe_tool"], [{ name: "probe_tool", args: {} }]);
	expect(listed).toEqual([{ tool: "probe_tool", isError: false, text: "probe ran" }]);
	expect(state.records).toEqual([{ called: true }]);
}, 60_000);

it("(b) always gives set_status and contact_supervisor, even when the definition does not list them", async () => {
	const state = await setup();
	const calls = [
		{ name: "set_status", args: { text: "Reading" } },
		{ name: "contact_supervisor", args: { reason: "progress_update", message: "found it" } },
	];
	// The built-in scout's tool list: neither name is listed, both are still usable.
	const unlisted = await run(state, ["read", "grep", "find", "ls", "webfetch"], calls);
	expect(unlisted.map(({ tool, isError }) => ({ tool, isError }))).toEqual([
		{ tool: "set_status", isError: false },
		{ tool: "contact_supervisor", isError: false },
	]);
	const listed = await run(state, ["read", "set_status", "contact_supervisor"], calls);
	expect(listed.map(({ tool, isError }) => ({ tool, isError }))).toEqual([
		{ tool: "set_status", isError: false },
		{ tool: "contact_supervisor", isError: false },
	]);
}, 60_000);

// T660: handoff_report joined the always-given names; only numbered bots' children define it.
it("(c) adds the host tools once and still strips nested dispatch", () => {
	expect(childToolAllowlist(["read", "webfetch"])).toEqual([
		"read",
		"webfetch",
		"set_status",
		"contact_supervisor",
		"handoff_report",
	]);
	expect(
		childToolAllowlist(["contact_supervisor", "read", "set_status", "subagent", "subagent_status"]),
	).toEqual(["contact_supervisor", "read", "set_status", "handoff_report"]);
});
