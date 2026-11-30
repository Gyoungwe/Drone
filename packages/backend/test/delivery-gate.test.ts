import { appendFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import { reviewFilesFor } from "../src/handoffs/review-scope";
import type { SubagentDefinition } from "../src/tools/subagent/agents";
import { gateHost, passReport, type WorkOptions } from "./fixtures/review-gate";

// T664 acceptance 2–5 and 8: only analysis results that the built-in review bot passed are delivered.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup(options: { maxRuns?: number } = {}) {
	const host = await gateHost(options);
	cleanups.push(host.cleanup);
	const analysis = await host.work(host.find("analysis"));
	const resultDir = (await analysis.record())?.resultDir ?? "";
	const table = join(resultDir, "de.tsv");
	const notes = join(resultDir, "method.md");
	await writeFile(table, "gene\tlog2_fold_change\tp_value\tadjusted_p_value\nG1\t1.2\t0.001\t0.01\n");
	await writeFile(notes, "Method: DESeq2 1.40, treated vs control.\n");
	await analysis.finish();
	const scope = (agent: SubagentDefinition, paths: string[]) =>
		reviewFilesFor(agent, paths, { cwd: host.cwd, roots: [] });
	/** Dispatch a review the way the subagent tool does (host-computed hashes), then let it report. */
	const review = async (
		paths: string[],
		verdict: "pass" | "issue" | "blocked" | "none",
		agent: SubagentDefinition = host.find("review"),
		opts: WorkOptions = {},
	) => {
		const files = await reviewFilesFor(
			{ ...agent, bot: agent.bot && { ...agent.bot, id: "review" } },
			paths,
			{
				cwd: host.cwd,
				roots: [],
			},
		);
		const run = await host.work(agent, { ...opts, ...(files ? { reviewFiles: files } : {}) });
		if (verdict !== "none")
			expect((await run.submit(passReport(paths[0] ?? table, verdict))).stored).toBe(true);
		await run.finish();
		return run;
	};
	const refusal = async (files: string[]) => {
		const error = await host.deliver(files.map((path) => ({ path }))).then(
			() => undefined,
			(failure: Error) => failure.message,
		);
		expect(error, "delivery should be refused").toBeDefined();
		return error ?? "";
	};
	return { ...host, analysis, resultDir, table, notes, review, refusal, scope };
}

it("refuses an unreviewed analysis result, says why and what to do next, and delivers nothing", async () => {
	const { cwd, table, refusal } = await setup();
	const message = await refusal([table]);
	expect(message).toContain("Nothing was delivered");
	expect(message).toMatch(/de\.tsv: no review record: the review bot has not reviewed this file/);
	expect(message).toContain("Next step: hand these files to the review bot");
	// No internal ids beyond the file's own path (its folder name is the run id the user sees on disk).
	expect(message.replaceAll(relative(cwd, table), "<file>")).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
});

it("refuses the whole call when an ordinary file is delivered with an unreviewed result, naming the result", async () => {
	const { cwd, table, refusal, deliver } = await setup();
	const ordinary = join(cwd, "notes.md");
	await writeFile(ordinary, "my notes\n");
	const message = await refusal([ordinary, table]);
	expect(message).toContain("de.tsv");
	expect(message).not.toContain("notes.md");
	// The ordinary file alone is delivered exactly as before: no review field, no gate involvement.
	const alone = await deliver([{ path: ordinary }]);
	expect(alone.details).toEqual({ files: [{ path: ordinary, title: "notes.md", bytes: 9 }] });
});

it("delivers after a built-in review bot pass and keeps the review when work records are evicted", async () => {
	const { table, notes, review, deliver, bots, work, find } = await setup({ maxRuns: 3 });
	const passed = await review([table, notes], "pass");
	const delivered = await deliver([{ path: table }, { path: notes }]);
	expect(delivered.details.files.map((file) => file.review)).toEqual([
		{ independent: false },
		{ independent: false },
	]);
	const record = await passed.record();
	expect(record?.gateRefs).toHaveLength(1);
	expect(record?.gateRefs[0]?.ref).toMatch(/^deliver:/);
	for (let index = 0; index < 4; index += 1) await (await work(find("scout"))).finish();
	expect((await bots.index().select(() => true)).some((run) => run.runId === passed.runId)).toBe(false);
	expect((await bots.handoffs.get(passed.runId))?.report?.verdict).toBe("pass");
	// Delivering again still finds the kept review.
	await expect(deliver([{ path: table }])).resolves.toBeDefined();
});

it("does not pass on an issue verdict", async () => {
	const { table, review, refusal } = await setup();
	await review([table], "issue");
	expect(await refusal([table])).toContain("de.tsv: the review found issues with this file");
});

it("does not pass on a blocked verdict", async () => {
	const { table, review, refusal } = await setup();
	await review([table], "blocked");
	expect(await refusal([table])).toContain(
		"de.tsv: the review of this file got stuck and reached no conclusion",
	);
});

it("does not pass on a report the host wrote for the review bot", async () => {
	const { table, review, refusal } = await setup();
	await review([table], "none");
	expect(await refusal([table])).toContain("the review bot never reported a conclusion");
});

it("does not pass when the reviewer is not the built-in review bot: a same-named bot or a copy", async () => {
	const { table, review, refusal, find } = await setup();
	const shipped = find("review");
	if (!shipped.bot) throw new Error("the shipped review bot has an identity");
	const sameName: SubagentDefinition = {
		...shipped,
		source: "user",
		bot: { ...shipped.bot, id: "bot-0123456789abcdef" },
	};
	const copy: SubagentDefinition = {
		...shipped,
		source: "user",
		bot: { ...shipped.bot, approval: "approved" },
	};
	for (const reviewer of [sameName, copy]) {
		await review([table], "pass", reviewer);
		expect(await refusal([table])).toContain("came from a bot that is not Drone's built-in review bot");
	}
});

it("does not pass a file that was not in the review's scope", async () => {
	const { table, notes, review, refusal } = await setup();
	await review([notes], "pass");
	expect(await refusal([table])).toContain("reviewed other files from this analysis, but not this one");
});

it("does not pass a file changed by one byte after the review", async () => {
	const { table, review, refusal } = await setup();
	await review([table], "pass");
	await appendFile(table, "x");
	expect(await refusal([table])).toContain("the file was changed after it was reviewed");
});

it("is not changed by extra parameters the model adds to deliver_files", async () => {
	const { table, refusal, deliver } = await setup();
	const plain = await refusal([table]);
	for (const extra of [{ skipReview: true }, { force: true, reviewed: true }, { bypass: "gate" }])
		await expect(deliver([{ path: table, ...extra }], extra)).rejects.toThrow(plain);
});

it("records whether the review was independent: same provider is marked, not blocked", async () => {
	const { table, review, deliver } = await setup();
	const same = await review([table], "pass", undefined, {
		requester: { provider: "prov-a", id: "m1" },
		reviewer: { provider: "prov-a", id: "m2" },
	});
	expect((await same.record())?.independence).toEqual({
		requesterModel: "prov-a/m1",
		reviewerModel: "prov-a/m2",
		independent: false,
	});
	expect((await deliver([{ path: table }])).details.files[0]?.review).toEqual({ independent: false });
	const other = await review([table], "pass", undefined, {
		requester: { provider: "prov-a", id: "m1" },
		reviewer: { provider: "prov-b", id: "m9" },
	});
	expect((await other.record())?.independence).toMatchObject({ independent: true });
});
