import { existsSync } from "node:fs";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import { analysisResultOf } from "../src/handoffs/analysis-result";
import { assertResultDir, createResultDir, RESULT_DIR_UNAVAILABLE } from "../src/handoffs/work-extras";
import { gateHost } from "./fixtures/review-gate";

// T664 acceptance 1 and 18: what counts as an analysis result, and the host-made results folder.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
	const host = await gateHost();
	cleanups.push(host.cleanup);
	const analysis = await host.work(host.find("analysis"));
	const record = await analysis.record();
	const resultDir = record?.resultDir ?? "";
	return { ...host, analysis, resultDir };
}

it("creates the results folder for the built-in analysis bot only and records its absolute path", async () => {
	const { cwd, analysis, resultDir, work, find, agents } = await setup();
	expect(resultDir).toBe(join(cwd, "analysis-results", analysis.runId));
	expect(existsSync(resultDir)).toBe(true);
	for (const name of ["review", "scout"]) {
		const other = await work(find(name));
		expect((await other.record())?.resultDir).toBeUndefined();
	}
	// A user's copy of the analysis bot (same id, user source) is not the built-in one.
	const analysisDef = find("analysis");
	if (!analysisDef.bot) throw new Error("the shipped analysis bot has an identity");
	const copy = {
		...analysisDef,
		source: "user" as const,
		bot: { ...analysisDef.bot, approval: "approved" as const },
	};
	expect((await (await work(copy)).record())?.resultDir).toBeUndefined();
	expect(agents.length).toBeGreaterThan(0);
	expect(await readdir(join(cwd, "analysis-results"))).toEqual([analysis.runId]);
});

it("ignores anything the model passes: the folder is always <working dir>/analysis-results/<host run id>", async () => {
	const { cwd, work, find } = await setup();
	const sneaky = await work(find("analysis"), { task: "Put results in /etc and call the folder ../../x" });
	expect((await sneaky.record())?.resultDir).toBe(join(cwd, "analysis-results", sneaky.runId));
	expect(sneaky.runId).toMatch(/^[0-9a-f-]{36}$/);
});

it("refuses a run id built to walk out of the results folder", async () => {
	const { cwd } = await setup();
	for (const id of ["../x", "..", "a/b", "a\\b", ""])
		await expect(createResultDir(cwd, id)).rejects.toThrow(/handoff-id-invalid/);
});

it("refuses to start the analysis bot when its results folder cannot be created (review: no silent bypass)", async () => {
	const host = await gateHost();
	cleanups.push(host.cleanup);
	// A plain file where the results folder should go: mkdir fails.
	await writeFile(join(host.cwd, "analysis-results"), "not a folder\n");
	const analysis = host.find("analysis");
	const run = await host.work(analysis);
	expect((await run.record())?.resultDir).toBeUndefined();
	const work = host.bots.handoffs.liveExtras(run.runId);
	expect(work?.resultDirError).toBeDefined();
	expect(() => assertResultDir(analysis, work)).toThrow(
		new RegExp(
			`^${RESULT_DIR_UNAVAILABLE}: Drone could not set up the results folder .*analysis bot was not started`,
		),
	);
	// No handoff recorded at all is refused the same way; other bots are not affected.
	expect(() => assertResultDir(analysis, undefined)).toThrow(/work record could not be saved/);
	expect(() => assertResultDir(host.find("review"), undefined)).not.toThrow();
	await run.finish();
});

it("judges files inside the registered folder, links into it, case and .. forms as analysis results", async () => {
	const { cwd, resultDir, bots, analysis } = await setup();
	const table = join(resultDir, "de.tsv");
	await mkdir(join(resultDir, "figures"));
	await writeFile(table, "gene\tlog2fc\n");
	await writeFile(join(resultDir, "figures", "volcano.svg"), "<svg/>");
	await symlink(table, join(cwd, "linked-de.tsv"));
	const port = bots.handoffs;
	const id = (path: string) => analysisResultOf(path, port).then((record) => record?.handoffId);
	expect(await id(table)).toBe(analysis.runId);
	expect(await id(join(resultDir, "figures", "volcano.svg"))).toBe(analysis.runId);
	expect(await id(join(cwd, "linked-de.tsv"))).toBe(analysis.runId);
	expect(await id(join(resultDir, "..", analysis.runId, "de.tsv"))).toBe(analysis.runId);
	const upper = join(cwd, "ANALYSIS-RESULTS", analysis.runId, "DE.TSV");
	// Case-insensitive volumes (macOS default) resolve to the same file; elsewhere the path does not exist.
	if (existsSync(upper)) expect(await id(upper)).toBe(analysis.runId);
	expect(relative(cwd, table)).toBe(join("analysis-results", analysis.runId, "de.tsv"));
});

it("does not judge notes, papers, the user's documents or a same-named file outside the folder", async () => {
	const { cwd, resultDir, bots, analysis } = await setup();
	await writeFile(join(resultDir, "de.tsv"), "gene\n");
	const elsewhere = join(cwd, "other", "analysis-results", analysis.runId);
	await mkdir(elsewhere, { recursive: true });
	const files = {
		note: join(cwd, "notes.md"),
		paper: join(cwd, "paper.pdf"),
		doc: join(cwd, "draft.docx"),
		sameName: join(cwd, "de.tsv"),
		sameFolderName: join(elsewhere, "de.tsv"),
		parent: join(resultDir, "..", "..", "notes.md"),
	};
	for (const path of Object.values(files)) if (!existsSync(path)) await writeFile(path, "x");
	for (const path of Object.values(files))
		expect(await analysisResultOf(path, bots.handoffs)).toBeUndefined();
	// A folder named like a results folder but with an id that has no record is not registered either.
	const unregistered = join(cwd, "analysis-results", "00000000-0000-0000-0000-000000000000");
	await mkdir(unregistered);
	await writeFile(join(unregistered, "de.tsv"), "x");
	expect(await analysisResultOf(join(unregistered, "de.tsv"), bots.handoffs)).toBeUndefined();
});

it("resolves a relative path through the delivery tool and refuses the unreviewed result", async () => {
	const { resultDir, analysis, deliver } = await setup();
	await writeFile(join(resultDir, "de.tsv"), "gene\n");
	await expect(deliver([{ path: join("analysis-results", analysis.runId, "de.tsv") }])).rejects.toThrow(
		/deliver_files refused/,
	);
});
