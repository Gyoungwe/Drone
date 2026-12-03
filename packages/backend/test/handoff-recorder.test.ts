import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotRunRecordSchema, HANDOFF_HISTORY_MAX, HandoffRecordSchema } from "@drone/shared";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import { BotRuntime } from "../src/bots/runtime";
import { HANDOFFS_DIR } from "../src/handoffs/store";
import type { SubagentDefinition } from "../src/tools/subagent/agents";

// T660 acceptance 3/4/6/7/8: the handoff store (one file per dispatch), reports and their
// resubmission, host-written outcomes, startup repair, retention and the query surface.

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const agent: SubagentDefinition = {
	name: "analysis",
	description: "",
	tools: ["read"],
	systemPrompt: "",
	source: "builtin",
	bot: {
		id: "analysis",
		state: "ready",
		issues: [],
		approval: "builtin",
		confirmedBefore: false,
		main: false,
		overridesBuiltin: false,
	},
};
const brief = {
	goal: "Which genes change?",
	scope: "counts v3",
	acceptance: "direction declared",
	verification: "readiness check",
	deliverables: "result path",
};

async function setup(options: { maxRuns?: number } = {}) {
	const root = await mkdtemp(join(tmpdir(), "drone-handoffs-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	await writeFile(join(cwd, "samples.tsv"), "id\nS1\n");
	const bots = new BotRuntime({
		agentDir: () => agentDir,
		isPrimarySession: (id) => id === "parent",
		...options,
	});
	let n = 0;
	const start = async (parent = "parent") => {
		n += 1;
		const session = {
			sessionId: `child-${n}`,
			sessionFile: `/s/child-${n}.jsonl`,
			sessionManager: { appendCustomEntry: () => undefined },
		};
		const handle = await bots.runs.start(
			{ agent, task: `task ${n}`, cwd, brief, indexParentSessionId: parent },
			session,
		);
		const runId = bots.runs.liveIdentity(session.sessionId)?.runId ?? "";
		return { handle, runId, session };
	};
	const done = { exitCode: 0, artifactPaths: {} };
	const evidence = [{ kind: "file", path: "samples.tsv", row: 7, label: "样本信息表 第 7 行" }];
	return { agentDir, cwd, bots, start, done, evidence };
}

describe("storage", () => {
	it("writes one file per handoff and links it from the run index", async () => {
		const { agentDir, bots, start, done } = await setup();
		const a = await start();
		const b = await start();
		expect((await readdir(join(agentDir, "drone", HANDOFFS_DIR))).sort()).toEqual(
			[`${a.runId}.json`, `${b.runId}.json`].sort(),
		);
		const record = JSON.parse(
			await readFile(join(agentDir, "drone", HANDOFFS_DIR, `${a.runId}.json`), "utf8"),
		);
		expect(Check(HandoffRecordSchema, record)).toBe(true);
		expect(record).toMatchObject({
			handoffId: a.runId,
			runId: a.runId,
			taskId: null,
			fromBotId: "main",
			toBotId: "analysis",
			parentSessionId: "parent",
			childSessionId: "child-1",
			brief,
			task: "task 1",
			reminded: false,
			gateRefs: [],
		});
		expect(record.report).toBeUndefined();
		await a.handle?.finish(done, false);
		await b.handle?.finish(done, false);
		const runs = (await bots.index().list("analysis")).runs;
		expect(runs.map((run) => run.handoffId).sort()).toEqual([a.runId, b.runId].sort());
		for (const run of runs) expect(Check(BotRunRecordSchema, run)).toBe(true);
	});

	it("reads old index records without a handoff id", async () => {
		const { agentDir, bots } = await setup();
		const old = {
			runId: "r-old",
			botId: "analysis",
			botName: "analysis",
			source: "builtin",
			projectDir: null,
			startedAt: 1,
			status: "done",
		};
		await mkdir(join(agentDir, "drone"), { recursive: true });
		await writeFile(join(agentDir, "drone", "bot-runs.json"), JSON.stringify({ v: 1, runs: [old] }));
		const page = await bots.index().list("analysis");
		expect(page.runs).toEqual([old]);
		expect(Check(BotRunRecordSchema, old)).toBe(true);
		expect(await bots.handoffs.list({ botId: "analysis" })).toEqual({ handoffs: [], total: 0, offset: 0 });
	});
});

describe("storage failures and retention", () => {
	it("keeps the run going when the handoff cannot be written", async () => {
		const { agentDir, bots, start, done } = await setup();
		await mkdir(join(agentDir, "drone"), { recursive: true });
		await writeFile(join(agentDir, "drone", HANDOFFS_DIR), "not a directory");
		const run = await start();
		expect(run.handle).toBeDefined();
		await run.handle?.finish(done, false);
		const [record] = (await bots.index().list("analysis")).runs;
		expect(record?.status).toBe("done");
		expect(record?.handoffId).toBeUndefined();
	});

	it("evicts handoffs with their runs except those a delivery gate referenced", async () => {
		const { agentDir, cwd, bots, start } = await setup({ maxRuns: 2 });
		const first = await start();
		const second = await start();
		await bots.handoffs.markGateReference({ runId: first.runId, ref: "delivery-1" });
		// T666: this fixture is the analysis bot, so its handoffs stay while their results folders exist.
		await rm(join(cwd, "analysis-results"), { recursive: true, force: true });
		await start();
		await start();
		expect((await bots.index().select(() => true)).length).toBe(2);
		expect(existsSync(join(agentDir, "drone", HANDOFFS_DIR, `${first.runId}.json`))).toBe(true);
		expect(existsSync(join(agentDir, "drone", HANDOFFS_DIR, `${second.runId}.json`))).toBe(false);
		expect(await bots.handoffs.get(first.runId)).toMatchObject({ gateRefs: [{ ref: "delivery-1" }] });
	});
});

describe("reports", () => {
	it.each(["pass", "issue", "blocked"] as const)("stores a %s report written by the bot", async (verdict) => {
		const { bots, start, evidence } = await setup();
		const { runId } = await start();
		const outcome = await bots.handoffs.submit(runId, {
			verdict,
			summary: "s",
			evidence,
			...(verdict === "blocked" ? { questions: [{ question: "Rename S5?", reason: "name mismatch" }] } : {}),
		});
		expect(outcome.stored).toBe(true);
		const record = await bots.handoffs.get(runId);
		expect(record?.report).toMatchObject({ verdict, author: "bot", submissions: 1, droppedFindings: 0 });
		expect(record?.report?.evidence[0]?.label).toBe("样本信息表 第 7 行");
		if (verdict === "blocked")
			expect(record?.report?.questions).toEqual([
				{ id: "q1", question: "Rename S5?", reason: "name mismatch" },
			]);
	});

	it("does not store a report without any valid evidence", async () => {
		const { bots, start } = await setup();
		const { runId } = await start();
		const outcome = await bots.handoffs.submit(runId, { verdict: "pass", summary: "done" });
		expect(outcome.stored).toBe(false);
		expect((await bots.handoffs.get(runId))?.report).toBeUndefined();
		expect(bots.handoffs.hasReport(runId)).toBe(false);
	});

	it("counts dropped findings per the last accepted submission and records how many were accepted", async () => {
		const { bots, start, evidence } = await setup();
		const { runId } = await start();
		const findings = [
			{ summary: "S5 not in matrix", evidence },
			{ summary: "batch effect weak" },
			{ summary: "S6 not in matrix", evidence },
		];
		await bots.handoffs.submit(runId, { verdict: "issue", summary: "mismatch", findings });
		expect((await bots.handoffs.get(runId))?.report).toMatchObject({ droppedFindings: 1, submissions: 1 });
		expect((await bots.handoffs.get(runId))?.report?.findings).toHaveLength(2);
		findings[1] = { summary: "batch effect weak", evidence };
		await bots.handoffs.submit(runId, { verdict: "issue", summary: "mismatch", findings });
		const report = (await bots.handoffs.get(runId))?.report;
		expect(report).toMatchObject({ droppedFindings: 0, submissions: 2, dropped: [] });
		expect(report?.findings).toHaveLength(3);
	});

	it("writes a host report when the run ends without one, and keeps the bot's report otherwise", async () => {
		const { bots, start, done, evidence } = await setup();
		const silent = await start();
		const failed = await start();
		const stopped = await start();
		const reported = await start();
		await bots.handoffs.submit(reported.runId, { verdict: "pass", summary: "ok", evidence });
		await silent.handle?.finish(done, false);
		await failed.handle?.finish({ exitCode: 1, error: "boom", artifactPaths: {} }, false);
		await stopped.handle?.finish(done, true);
		await reported.handle?.finish(done, false);
		const report = async (runId: string) => (await bots.handoffs.get(runId))?.report;
		expect(await report(silent.runId)).toMatchObject({
			verdict: "blocked",
			author: "host",
			hostReason: "no-report",
		});
		expect(await report(failed.runId)).toMatchObject({
			verdict: "blocked",
			author: "host",
			hostReason: "run-failed",
		});
		expect(await report(stopped.runId)).toMatchObject({ author: "host", hostReason: "run-aborted" });
		expect(await report(reported.runId)).toMatchObject({ verdict: "pass", author: "bot" });
	});
});

describe("submission history", () => {
	it("appends every accepted submission and flags a changed or flagged verdict", async () => {
		const { bots, start, evidence } = await setup();
		const { runId } = await start();
		await bots.handoffs.submit(runId, { verdict: "issue", summary: "names differ", evidence });
		await bots.handoffs.submit(runId, { verdict: "pass", summary: "fine after all" });
		await bots.handoffs.submit(runId, { verdict: "pass", summary: "fine", evidence });
		const record = await bots.handoffs.get(runId);
		expect(record?.report).toMatchObject({ verdict: "pass", summary: "fine", submissions: 2 });
		expect(record?.history).toEqual([
			{
				verdict: "issue",
				author: "bot",
				summary: "names differ",
				evidenceCount: 1,
				droppedFindings: 0,
				submittedAt: expect.any(Number),
			},
			{
				verdict: "pass",
				author: "bot",
				summary: "fine",
				evidenceCount: 1,
				droppedFindings: 0,
				submittedAt: expect.any(Number),
			},
		]);
		expect(record).toMatchObject({ verdictChanged: true, everFlagged: true });
	});

	it("records host-written outcomes in the history too", async () => {
		const { bots, start, done } = await setup();
		const silent = await start();
		await silent.handle?.finish(done, false);
		const record = await bots.handoffs.get(silent.runId);
		expect(record?.history).toEqual([
			expect.objectContaining({
				verdict: "blocked",
				author: "host",
				hostReason: "no-report",
				evidenceCount: 0,
			}),
		]);
		expect(record).toMatchObject({ verdictChanged: false, everFlagged: true });
	});

	it(`refuses submissions beyond ${HANDOFF_HISTORY_MAX} and keeps the last accepted one`, async () => {
		const { bots, start, evidence } = await setup();
		const { runId } = await start();
		for (let n = 1; n <= HANDOFF_HISTORY_MAX; n += 1)
			await bots.handoffs.submit(runId, { verdict: "pass", summary: `try ${n}`, evidence });
		await expect(
			bots.handoffs.submit(runId, { verdict: "issue", summary: "late", evidence }),
		).rejects.toThrow(/^handoff-report-limit: /);
		const record = await bots.handoffs.get(runId);
		expect(record?.history).toHaveLength(HANDOFF_HISTORY_MAX);
		expect(record?.report).toMatchObject({ verdict: "pass", summary: `try ${HANDOFF_HISTORY_MAX}` });
		expect(record).toMatchObject({ verdictChanged: false, everFlagged: false });
	});
});

describe("startup repair", () => {
	it("marks interrupted runs' handoffs as blocked by the host and leaves reported ones alone", async () => {
		const { agentDir, start, evidence, bots } = await setup();
		const lost = await start();
		const reported = await start();
		await bots.handoffs.submit(reported.runId, { verdict: "issue", summary: "found", evidence });
		// A new process: the previous one died with both runs still `running`.
		const restarted = new BotRuntime({ agentDir: () => agentDir });
		expect(await restarted.recoverInterruptedRuns()).toBe(2);
		expect((await restarted.handoffs.get(lost.runId))?.report).toMatchObject({
			verdict: "blocked",
			author: "host",
			hostReason: "run-interrupted",
		});
		expect((await restarted.handoffs.get(reported.runId))?.report).toMatchObject({
			verdict: "issue",
			author: "bot",
		});
	});

	it("repairs a failed run whose handoff has no report", async () => {
		const { agentDir, bots, start } = await setup();
		const { runId } = await start();
		await bots.index().finish(runId, { status: "error", endedAt: 2 });
		const restarted = new BotRuntime({ agentDir: () => agentDir });
		await restarted.recoverInterruptedRuns();
		expect((await restarted.handoffs.get(runId))?.report).toMatchObject({
			author: "host",
			hostReason: "run-failed",
		});
	});

	it("leaves no handoff without an outcome when the process dies while the run is finishing", async () => {
		const { agentDir, bots, start, done } = await setup();
		const { handle, runId } = await start();
		// The process dies while the host is closing the handoff (the write never lands).
		bots.handoffs.close = () => new Promise<void>(() => undefined);
		void handle?.finish(done, false);
		await new Promise((resolve) => setTimeout(resolve, 50));
		const restarted = new BotRuntime({ agentDir: () => agentDir });
		await restarted.recoverInterruptedRuns();
		expect((await restarted.handoffs.get(runId))?.report).toMatchObject({
			author: "host",
			verdict: "blocked",
		});
	});
});

describe("queries", () => {
	it("gets by run id, lists by bot or parent newest first with paging, and marks gate references once", async () => {
		const { bots, start } = await setup();
		const a = await start("parent");
		const b = await start("other");
		const c = await start("parent");
		expect((await bots.handoffs.get(b.runId))?.parentSessionId).toBe("other");
		expect(await bots.handoffs.get("nope")).toBeNull();
		expect(await bots.handoffs.get("../../etc/passwd")).toBeNull();
		const byBot = await bots.handoffs.list({ botId: "analysis", offset: 1, limit: 1 });
		expect(byBot.total).toBe(3);
		expect(byBot.handoffs.map((record) => record.runId)).toEqual([b.runId]);
		const byParent = await bots.handoffs.list({ parentSessionId: "parent" });
		expect(byParent.handoffs.map((record) => record.runId)).toEqual([c.runId, a.runId]);
		await bots.handoffs.markGateReference({ runId: a.runId, ref: "delivery-1" });
		const marked = await bots.handoffs.markGateReference({ runId: a.runId, ref: "delivery-1" });
		expect(marked.gateRefs.map((ref) => ref.ref)).toEqual(["delivery-1"]);
		await expect(bots.handoffs.markGateReference({ runId: "missing", ref: "x" })).rejects.toThrow(
			/^handoff-not-found/,
		);
	});

	it("announces every change", async () => {
		const { bots, start, evidence } = await setup();
		const seen: string[] = [];
		bots.handoffs.onChanged((record) => seen.push(record.report?.verdict ?? "open"));
		const { runId } = await start();
		await bots.handoffs.submit(runId, { verdict: "pass", summary: "ok", evidence });
		expect(seen).toEqual(["open", "pass"]);
	});

	it("keeps concurrent dispatches apart", async () => {
		const { bots, start, evidence } = await setup();
		const [a, b] = await Promise.all([start(), start()]);
		await Promise.all([
			bots.handoffs.submit(a.runId, { verdict: "pass", summary: "a", evidence }),
			bots.handoffs.submit(b.runId, { verdict: "issue", summary: "b", evidence }),
		]);
		expect((await bots.handoffs.get(a.runId))?.report?.summary).toBe("a");
		expect((await bots.handoffs.get(b.runId))?.report?.summary).toBe("b");
	});
});
