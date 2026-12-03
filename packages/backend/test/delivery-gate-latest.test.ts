import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BotRunRecord } from "@drone/shared";
import { afterEach, describe, expect, it } from "vitest";
import { reviewFilesFor } from "../src/handoffs/review-scope";
import { gateHost, passReport } from "./fixtures/review-gate";
import { signedGate, UNVERIFIABLE } from "./fixtures/signed-gate";

// T670: for each file the gate judges only the latest review in dispatch order (the analysis record's signed
// reviewRuns); an earlier pass never counts once a later review exists, and a review still running is refused.
// The unsigned run index only says whether that one review has ended, so editing it cannot bring back an older pass.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const ISSUE = "de.tsv: the review found issues with this file";
const PENDING = "de.tsv: no review record yet: the review of this file has not finished";
const HOST = "de.tsv: the review of this file got stuck: the review bot never reported a conclusion";
const BLOCKED = "de.tsv: the review of this file got stuck and reached no conclusion";

/** Let the clock move so two finishes get different end times. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function setup() {
	const host = await gateHost();
	cleanups.push(host.cleanup);
	const analysis = await host.work(host.find("analysis"));
	const table = join((await analysis.record())?.resultDir ?? "", "de.tsv");
	await writeFile(table, "gene\tlog2_fold_change\tadjusted_p_value\nG1\t1.2\t0.01\n");
	await analysis.finish();
	/** Start a review of the table (host-computed hashes); "none" = the bot does not report. */
	const start = async (verdict: "pass" | "issue" | "none") => {
		const files = await reviewFilesFor(host.find("review"), [table], { cwd: host.cwd, roots: [] });
		const run = await host.work(host.find("review"), files ? { reviewFiles: files } : {});
		if (verdict !== "none") expect((await run.submit(passReport(table, verdict))).stored).toBe(true);
		return run;
	};
	const review = async (verdict: "pass" | "issue" | "none") => {
		const run = await start(verdict);
		await run.finish();
		await tick();
		return run;
	};
	const deliver = () => host.deliver([{ path: table }]);
	const refusal = () =>
		deliver().then(
			() => "delivered",
			(failure: Error) => failure.message,
		);
	return { ...host, table, start, review, deliver, refusal };
}

it("refuses when a pass is followed by a review that found issues", async () => {
	const { review, refusal } = await setup();
	await review("pass");
	await review("issue");
	expect(await refusal()).toContain(ISSUE);
});

it("delivers when a review that found issues is followed by a pass", async () => {
	const { review, deliver } = await setup();
	await review("issue");
	const passed = await review("pass");
	const delivered = await deliver();
	expect(delivered.details.files[0]?.review).toEqual({ independent: false });
	expect((await passed.record())?.gateRefs).toHaveLength(1);
});

it("refuses a pass handed in while the review is still running, and delivers once it has ended", async () => {
	const { start, refusal, deliver } = await setup();
	const running = await start("pass");
	expect(await refusal()).toContain(PENDING);
	await running.finish();
	await expect(deliver()).resolves.toBeDefined();
	expect((await running.record())?.gateRefs).toHaveLength(1);
});

it("refuses while the latest review is still running, without going back to an earlier one", async () => {
	const { review, start, refusal, deliver } = await setup();
	await review("pass");
	const running = await start("pass");
	expect(await refusal()).toContain(PENDING);
	await running.finish();
	await expect(deliver()).resolves.toBeDefined();
	await start("issue");
	expect(await refusal()).toContain(PENDING);
});

it("refuses when the latest review is one the host recorded, even after an earlier pass", async () => {
	const { review, refusal } = await setup();
	await review("pass");
	await review("none");
	expect(await refusal()).toContain(HOST);
});

it("refuses a pass from a review whose work was stopped", async () => {
	const { start, refusal } = await setup();
	const stopped = await start("pass");
	await stopped.finish(true);
	expect(await refusal()).toContain(BLOCKED);
});

it("orders by when the review was dispatched, not when its work ended", async () => {
	const { start, refusal, deliver } = await setup();
	const first = await start("pass");
	const second = await start("issue");
	await second.finish();
	await tick();
	await first.finish();
	expect(await refusal()).toContain(ISSUE);
	const third = await start("issue");
	const fourth = await start("pass");
	await fourth.finish();
	await tick();
	await third.finish();
	await expect(deliver()).resolves.toBeDefined();
});

describe("the run index is not signed: editing it outside Drone does not bring back an earlier pass", () => {
	/** Rewrite bot-runs.json with plain file operations, the way a shell outside Drone would. */
	const editRuns = async (agentDir: string, edit: (runs: BotRunRecord[]) => BotRunRecord[]) => {
		const path = join(agentDir, "drone", "bot-runs.json");
		const file = JSON.parse(await readFile(path, "utf8")) as { v: 1; runs: BotRunRecord[] };
		await writeFile(path, JSON.stringify({ ...file, runs: edit(file.runs) }));
	};

	it("refuses when the later issue review is marked running again", async () => {
		const { review, refusal, agentDir } = await setup();
		await review("pass");
		const issue = await review("issue");
		await editRuns(agentDir, (runs) =>
			runs.map((run) =>
				run.runId === issue.runId ? { ...run, status: "running", endedAt: undefined } : run,
			),
		);
		expect(await refusal()).toContain(PENDING);
	});

	it("refuses when the later issue review's run record is deleted", async () => {
		const { review, refusal, agentDir } = await setup();
		await review("pass");
		const issue = await review("issue");
		await editRuns(agentDir, (runs) => runs.filter((run) => run.runId !== issue.runId));
		expect(await refusal()).toContain(PENDING);
	});

	it("refuses when the end times are swapped so the earlier pass looks later", async () => {
		const { review, refusal, agentDir } = await setup();
		const pass = await review("pass");
		const issue = await review("issue");
		await editRuns(agentDir, (runs) =>
			runs.map((run) =>
				run.runId === pass.runId
					? { ...run, endedAt: Date.now() + 60_000 }
					: run.runId === issue.runId
						? { ...run, endedAt: 1 }
						: run,
			),
		);
		expect(await refusal()).toContain(ISSUE);
	});
});

it("delivers when both reviews passed, the file changed in between, and the latest matches it", async () => {
	const { review, table, refusal, deliver } = await setup();
	await review("pass");
	await appendFile(table, "G2\t-0.4\t0.2\n");
	expect(await refusal()).toContain("de.tsv: the file was changed after it was reviewed");
	await review("pass");
	await expect(deliver()).resolves.toBeDefined();
});

it("does not fall back to an earlier pass when the latest review record was changed outside Drone", async () => {
	const host = await signedGate();
	cleanups.push(host.cleanup);
	await host.review("pass");
	await tick();
	const issue = await host.review("issue");
	await host.tamper(issue.runId, (raw) => {
		raw.reviewFiles = [];
	});
	await host.tamper(issue.runId, (raw) => {
		if (raw.report) raw.report.summary = "edited";
	});
	expect(await host.refusal()).toContain(UNVERIFIABLE);
});

describe("the latest review's record is gone or unreadable: refused, no going back to an earlier pass", () => {
	it("refuses when the later issue review's record file is deleted", async () => {
		const host = await signedGate();
		cleanups.push(host.cleanup);
		await host.review("pass");
		const issue = await host.review("issue");
		await rm(host.recordFile(issue.runId));
		expect(await host.bots.handoffs.get(issue.runId)).toBeNull();
		expect(await host.refusal()).toContain(UNVERIFIABLE);
	});

	it("refuses when the later issue review's record file cannot be read", async () => {
		const host = await signedGate();
		cleanups.push(host.cleanup);
		await host.review("pass");
		const issue = await host.review("issue");
		await writeFile(host.recordFile(issue.runId), "{ not json");
		expect(await host.refusal()).toContain(UNVERIFIABLE);
	});

	it("still delivers when only an earlier review's record is gone", async () => {
		const host = await signedGate();
		cleanups.push(host.cleanup);
		const issue = await host.review("issue");
		await host.review("pass");
		await rm(host.recordFile(issue.runId));
		await expect(host.deliver([{ path: host.table }])).resolves.toBeDefined();
	});
});
