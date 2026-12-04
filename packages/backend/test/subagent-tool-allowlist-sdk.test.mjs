import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { childToolAllowlist } from "../src/bots/dispatch";
import { SessionTraces } from "../src/session/traces";
import { runSubagent } from "../src/tools/subagent/runner";
import { bundledExtensionHarness } from "./fixtures/bundled-extension.mjs";

// T657 step 0: what does a definition's `tools:` list do to managed native package tools and to
// the host tools the runner always passes as customTools (set_status, contact_supervisor)?
// SDK 1.1.0 `AgentSession._refreshToolRegistry` filters extension tools and customTools through
// `_isAllowedTool` (dist/core/agent-session.js:2927-2942, :1237-1243), so both would be
// absent unless listed. The runner therefore always adds the two host tools (childToolAllowlist).

async function setup() {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "drone-allowlist-sdk-")));
	const agentDir = join(cwd, "agent");
	await mkdir(agentDir);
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
	const records = [];
	const extensionHarness = await bundledExtensionHarness(
		cwd,
		"pi-evidence",
		["probe_tool", "deferred_probe", "set_status"],
		{
			outputs: { probe_tool: "probe ran", deferred_probe: "deferred ran", set_status: "status updated" },
			deferred: ["deferred_probe"],
			onCall: (name) => {
				if (name === "probe_tool" || name === "deferred_probe") records.push({ name, called: true });
			},
		},
	);
	onTestFinished(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	const deps = {
		getModelRuntime: async () => runtime,
		getSubagentModel: async () => undefined,
		gate: { confirm: async () => true },
		traces: new SessionTraces(),
		extensionHarness,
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

it("(a) hides an unlisted bundled read-only extension tool and the extension never receives the call", async () => {
	const state = await setup();
	const results = await run(state, ["read"], [{ name: "probe_tool", args: {} }]);
	expect(results).toEqual([{ tool: "probe_tool", isError: true, text: "Tool probe_tool not found" }]);
	expect(state.records).toEqual([]);
	// Positive control: listing the tool makes the same package tool reachable.
	const listed = await run(state, ["read", "probe_tool"], [{ name: "probe_tool", args: {} }]);
	expect(listed).toEqual([{ tool: "probe_tool", isError: false, text: "probe ran" }]);
	expect(state.records).toEqual([{ name: "probe_tool", called: true }]);
}, 60_000);

it("(a2) activates deferred bundled extension tools when listed in the bot allowlist", async () => {
	const state = await setup();
	const hidden = await run(state, ["read"], [{ name: "deferred_probe", args: {} }]);
	expect(hidden).toEqual([{ tool: "deferred_probe", isError: true, text: "Tool deferred_probe not found" }]);
	const listed = await run(state, ["read", "deferred_probe"], [{ name: "deferred_probe", args: {} }]);
	expect(listed).toEqual([{ tool: "deferred_probe", isError: false, text: "deferred ran" }]);
	expect(state.records).toEqual([{ name: "deferred_probe", called: true }]);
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
