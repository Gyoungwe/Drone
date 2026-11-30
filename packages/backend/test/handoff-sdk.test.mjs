import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { BotRuntime } from "../src/bots/runtime";
import { firstChildMessage } from "../src/handoffs/brief";
import { HANDOFF_REMINDER } from "../src/handoffs/child";
import { SessionTraces } from "../src/session/traces";
import { runSubagent } from "../src/tools/subagent/runner";
import { makeSubagentTool } from "../src/tools/subagent/tool";

// T660 acceptance 1/2/5 on the real SDK with a scripted model: a numbered bot's child always has
// handoff_report (even when its tools list omits it) and gets the rendered brief as its first
// message; scout and plain definitions get neither; a bot that stops without a report is reminded
// exactly once (with deliverAs) and otherwise the host records "blocked: no report".

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const meta = (id) => ({
	id,
	state: "ready",
	issues: [],
	approval: "builtin",
	confirmedBefore: false,
	main: false,
	overridesBuiltin: false,
});
const definition = (name, bot) => ({
	name,
	description: "",
	tools: ["read"],
	systemPrompt: "Answer briefly.",
	source: "builtin",
	...(bot ? { bot: meta(bot) } : {}),
});
const ANALYSIS = definition("analysis", "analysis");
const SCOUT = { ...definition("scout", "scout"), tools: ["read", "grep", "find", "ls", "webfetch"] };
const PLAIN = definition("plain");
const BRIEF = {
	goal: "Which genes change between treated and control?",
	scope: "Only the registered counts v3",
	acceptance: "Result table with direction declared",
	verification: "Readiness check passes",
	deliverables: "Result path and manifest path",
};
const CONCLUSION = "DE done: 412 genes up and 380 down in treated vs control.";
const EVIDENCE = [{ kind: "file", path: "samples.tsv", row: 7, label: "样本信息表 第 7 行" }];

async function setup() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-handoff-sdk-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	await writeFile(join(cwd, "samples.tsv"), "id\tgroup\nS1\tctl\n");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "handoff-offline", tokensPerSecond: 0 });
	runtime.registerNativeProvider(faux.provider);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
	const bots = new BotRuntime({ agentDir: () => agentDir });
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const deps = {
		getModelRuntime: async () => runtime,
		getSubagentModel: async () => undefined,
		gate: { confirm: async () => false },
		traces: new SessionTraces(),
		bots,
	};
	const sent = vi.spyOn(AgentSession.prototype, "sendUserMessage");
	const run = async (agent, responses, extra = {}) => {
		faux.setResponses(responses.map((response) => fauxAssistantMessage(response)));
		const result = await runSubagent(deps, {
			agent,
			task: "Run differential expression",
			cwd,
			projectTrusted: true,
			model: faux.getModel(),
			parentSessionId: "parent-1",
			...extra,
		});
		expect(result.exitCode, result.error).toBe(0);
		return { result, transcript: await transcript(result.artifactPaths.jsonlPath) };
	};
	return { bots, deps, run, sent, faux, cwd, runtime };
}

async function transcript(file) {
	const entries = (await readFile(file, "utf8")).split("\n").filter(Boolean).map(JSON.parse);
	const messages = entries.filter((entry) => entry.type === "message").map((entry) => entry.message);
	const text = (message) =>
		typeof message.content === "string"
			? message.content
			: message.content.map((block) => block.text ?? "").join("");
	return {
		users: messages.filter((message) => message.role === "user").map(text),
		tools: messages
			.filter((message) => message.role === "toolResult")
			.map((message) => ({ tool: message.toolName, isError: message.isError === true, text: text(message) })),
	};
}

const reportCall = (args) => fauxToolCall("handoff_report", args);

/** The built-in analysis bot also gets its host-made results folder in the first message (T664). */
async function expectedFirstMessage(bots) {
	const [run] = (await bots.index().list("analysis")).runs;
	const resultDir = (await bots.handoffs.get(run?.handoffId ?? ""))?.resultDir;
	expect(resultDir).toMatch(/analysis-results/);
	return firstChildMessage({
		task: "Run differential expression",
		brief: BRIEF,
		work: { record: { resultDir } },
	});
}

it("gives a numbered bot handoff_report and the brief; its report is stored and no reminder is sent", async () => {
	const { bots, run, sent } = await setup();
	const { result, transcript: t } = await run(
		ANALYSIS,
		[reportCall({ verdict: "pass", summary: "Done as briefed", evidence: EVIDENCE }), "done"],
		{ brief: BRIEF },
	);
	expect(t.users).toEqual([await expectedFirstMessage(bots)]);
	expect(t.tools).toEqual([
		{ tool: "handoff_report", isError: false, text: expect.stringContaining("verdict: pass") },
	]);
	expect(sent).not.toHaveBeenCalled();
	const [record] = (await bots.index().list("analysis")).runs;
	expect(record?.childSessionId).toBe(result.sessionId);
	const handoff = await bots.handoffs.get(record?.handoffId ?? "");
	expect(handoff).toMatchObject({ brief: BRIEF, reminded: false });
	expect(handoff?.report).toMatchObject({ verdict: "pass", author: "bot", submissions: 1 });
	expect(handoff?.report?.evidence[0]).toMatchObject({ kind: "file", label: "样本信息表 第 7 行", row: 7 });
});

it.each([
	["scout", SCOUT],
	["a definition without a bot identity", PLAIN],
])("%s has no handoff_report and gets the task text byte for byte", async (_label, agent) => {
	const { run, sent, bots } = await setup();
	const { transcript: t } = await run(agent, [
		reportCall({ verdict: "pass", summary: "x", evidence: EVIDENCE }),
		"done",
	]);
	expect(t.users).toEqual(["Run differential expression"]);
	expect(t.tools).toEqual([{ tool: "handoff_report", isError: true, text: "Tool handoff_report not found" }]);
	expect(sent).not.toHaveBeenCalled();
	for (const run of await bots.index().select(() => true)) expect(run.handoffId).toBeUndefined();
});

it("reminds a bot that stops without a report exactly once, then records the host's blocked report", async () => {
	const { bots, run, sent } = await setup();
	const { result, transcript: t } = await run(
		ANALYSIS,
		[CONCLUSION, "Still nothing to report.", "Nothing.", "Nothing."],
		{ brief: BRIEF },
	);
	// The parent gets the bot's own conclusion, not the last line after the reminder.
	expect(result.content).toBe(CONCLUSION);
	expect(sent).toHaveBeenCalledTimes(1);
	expect(sent).toHaveBeenCalledWith(HANDOFF_REMINDER, { deliverAs: "followUp" });
	expect(t.users).toHaveLength(2);
	expect(t.users[1]).toBe(HANDOFF_REMINDER);
	const [record] = (await bots.index().list("analysis")).runs;
	const handoff = await bots.handoffs.get(record?.handoffId ?? "");
	expect(handoff?.reminded).toBe(true);
	expect(handoff?.report).toMatchObject({ verdict: "blocked", author: "host", hostReason: "no-report" });
});

it("uses the report a reminded bot then submits", async () => {
	const { bots, run, sent } = await setup();
	const { result } = await run(
		ANALYSIS,
		[CONCLUSION, reportCall({ verdict: "issue", summary: "Two names differ", evidence: EVIDENCE }), "ok"],
		{ brief: BRIEF },
	);
	expect(result.content).toBe(
		`${CONCLUSION}\n\nHandoff report (submitted after a reminder): issue\nTwo names differ`,
	);
	expect(sent).toHaveBeenCalledTimes(1);
	const [record] = (await bots.index().list("analysis")).runs;
	const handoff = await bots.handoffs.get(record?.handoffId ?? "");
	expect(handoff?.report).toMatchObject({ verdict: "issue", author: "bot", summary: "Two names differ" });
});

it("tells the bot which findings were dropped and refuses a report without evidence", async () => {
	const { bots, run } = await setup();
	const findings = [
		{ summary: "S5 missing", evidence: EVIDENCE },
		{ summary: "batch effect weak" },
		{ summary: "S6 missing", evidence: EVIDENCE },
	];
	const { transcript: t } = await run(
		ANALYSIS,
		[
			reportCall({ verdict: "pass", summary: "no evidence" }),
			reportCall({ verdict: "issue", summary: "mismatch", findings }),
			"done",
		],
		{ brief: BRIEF },
	);
	expect(t.tools[0]).toMatchObject({
		isError: true,
		text: expect.stringMatching(/^handoff-report-rejected:/),
	});
	expect(t.tools[1]?.isError).toBe(false);
	expect(t.tools[1]?.text).toContain('finding #2 "batch effect weak": no evidence');
	const [record] = (await bots.index().list("analysis")).runs;
	const report = (await bots.handoffs.get(record?.handoffId ?? ""))?.report;
	expect(report).toMatchObject({ verdict: "issue", droppedFindings: 1, submissions: 1 });
	expect(report?.findings).toHaveLength(2);
});

it("carries the brief from the subagent tool to the child session", async () => {
	const { bots, deps, faux, cwd, sent } = await setup();
	faux.setResponses([
		fauxAssistantMessage(reportCall({ verdict: "pass", summary: "ok", evidence: EVIDENCE })),
		fauxAssistantMessage("done"),
	]);
	const tool = makeSubagentTool({ ...deps, discover: async () => [ANALYSIS] });
	const ctx = {
		cwd,
		hasUI: false,
		model: faux.getModel(),
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "parent-1" },
	};
	const result = await tool.execute(
		"call",
		{ agent: "analysis", task: "Run differential expression", brief: BRIEF },
		undefined,
		undefined,
		ctx,
	);
	expect(result.isError).toBeUndefined();
	const child = result.details.results[0];
	const t = await transcript(child.artifactPaths.jsonlPath);
	expect(t.users).toEqual([await expectedFirstMessage(bots)]);
	expect(sent).not.toHaveBeenCalled();
	const [record] = (await bots.index().list("analysis")).runs;
	expect((await bots.handoffs.get(record?.handoffId ?? ""))?.report?.verdict).toBe("pass");
});
