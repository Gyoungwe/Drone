import { createHash, randomUUID } from "node:crypto";
import { appendFile, copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotRuntime } from "../src/bots/runtime";
import { reviewFilesFor, sha256File } from "../src/handoffs/review-scope";
import { HANDOFFS_DIR } from "../src/handoffs/store";
import { initLogging } from "../src/log";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";
import { passReport } from "./fixtures/review-gate";
import { signedGate, UNVERIFIABLE } from "./fixtures/signed-gate";
import { keyLeakNeedles } from "./fixtures/test-keychain";

// T666 acceptance 1–3: every host write signs the handoff record; any change made outside Drone makes the
// delivery gate refuse with "cannot be verified"; the key never shows up in logs, records, IPC or tool text.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
	const host = await signedGate();
	cleanups.push(host.cleanup);
	return host;
}

describe("signing at every host write", () => {
	it("keeps a valid signature after open, report, host-written report, reminder, review link and gate mark", async () => {
		const { analysis, review, deliver, table, bots, raw, find, work } = await setup();
		const valid = async (runId: string) => {
			expect((await bots.handoffs.get(runId))?.signatureValid).toBe(true);
			const onDisk = await raw(runId);
			expect(onDisk.signature).toMatch(/^[0-9a-f]{64}$/);
			expect(onDisk).not.toHaveProperty("signatureValid");
		};
		// Opened, then linked to by a review (reviewRuns appended by the host).
		await valid(analysis.runId);
		const reviewed = await review("pass");
		expect((await bots.handoffs.get(analysis.runId))?.reviewRuns).toEqual([reviewed.runId]);
		await valid(analysis.runId);
		// A report from the bot.
		await valid(reviewed.runId);
		// A host-written report (the bot finished without reporting) and a reminder.
		const silent = await work(find("review"));
		await bots.handoffs.markReminded(silent.runId);
		await silent.finish();
		expect((await bots.handoffs.get(silent.runId))?.report?.author).toBe("host");
		await valid(silent.runId);
		// Marked by the gate on delivery.
		const delivered = await deliver([{ path: table }]);
		expect(delivered.details.files[0]?.review).toBeDefined();
		expect((await bots.handoffs.get(reviewed.runId))?.gateRefs).toHaveLength(1);
		await valid(reviewed.runId);
		await valid(analysis.runId);
	});

	it("hands records out without the signature, only with whether it verified", async () => {
		const { analysis, bots, review } = await setup();
		await review("pass");
		const seen: unknown[] = [];
		bots.handoffs.onChanged((record) => seen.push(record));
		await bots.handoffs.markGateReference({ runId: analysis.runId, ref: "x" });
		const page = await bots.handoffs.list({ parentSessionId: "main-session" });
		for (const record of [await bots.handoffs.get(analysis.runId), ...page.handoffs, ...seen])
			expect(record).not.toHaveProperty("signature");
		expect(page.handoffs.every((record) => record.signatureValid === true)).toBe(true);
	});
});

describe("changes made outside Drone (T664 review's attacks, redone)", () => {
	it("delivers the untouched record (control)", async () => {
		const { review, deliver, table } = await setup();
		await review("pass");
		await expect(deliver([{ path: table }])).resolves.toBeDefined();
	});

	it("refuses when the verdict is flipped from issue to pass", async () => {
		const { review, tamper, refusal } = await setup();
		const run = await review("issue");
		await tamper(run.runId, (raw) => {
			if (raw.report) raw.report.verdict = "pass";
			for (const entry of raw.history) entry.verdict = "pass";
			raw.everFlagged = false;
		});
		expect(await refusal()).toContain(UNVERIFIABLE);
	});

	it("refuses when the author is changed from host to bot", async () => {
		const { review, tamper, refusal } = await setup();
		const run = await review("none");
		await tamper(run.runId, (raw) => {
			if (raw.report) Object.assign(raw.report, { author: "bot", verdict: "pass", hostReason: undefined });
		});
		expect(await refusal()).toContain(UNVERIFIABLE);
	});

	it("refuses when the file digest is rewritten to match a changed file", async () => {
		const { review, tamper, refusal, table } = await setup();
		const run = await review("pass");
		await appendFile(table, "X");
		const { sha256 } = await sha256File(table);
		await tamper(run.runId, (raw) => {
			for (const file of raw.reviewFiles ?? []) file.sha256 = sha256;
		});
		expect(await refusal()).toContain(UNVERIFIABLE);
	});
});

describe("more changes made outside Drone", () => {
	it("refuses when an entry is deleted from the history", async () => {
		const { tamper, refusal, find, work, cwd, table } = await setup();
		// The review bot first reported an issue, then pass; someone hides the issue from the history.
		const files = await reviewFilesFor(find("review"), [table], { cwd, roots: [] });
		const run = await work(find("review"), files ? { reviewFiles: files } : {});
		await run.submit(passReport(table, "issue"));
		await run.submit(passReport(table, "pass"));
		await run.finish();
		expect((await run.record())?.history.map((entry) => entry.verdict)).toEqual(["issue", "pass"]);
		await tamper(run.runId, (raw) => {
			raw.history = raw.history.filter((entry) => entry.verdict !== "issue");
			raw.verdictChanged = false;
			raw.everFlagged = false;
		});
		expect(await refusal()).toContain(UNVERIFIABLE);
	});

	it("refuses when another record's signature is copied over", async () => {
		const { review, tamper, refusal, raw, bots } = await setup();
		const issue = await review("issue");
		const other = await review("none");
		const borrowed = (await raw(other.runId)).signature;
		await tamper(issue.runId, (record) => {
			if (record.report) record.report.verdict = "pass";
			record.signature = borrowed;
		});
		// T670: the tampered record does not count; the latest valid review (host-recorded) decides.
		expect((await bots.handoffs.get(issue.runId))?.signatureValid).toBe(false);
		expect(await refusal()).toContain("the review bot never reported a conclusion");
	});

	it("refuses when the signature field is deleted", async () => {
		const { review, tamper, refusal } = await setup();
		const run = await review("pass");
		await tamper(run.runId, (raw) => {
			delete raw.signature;
		});
		expect(await refusal()).toContain(UNVERIFIABLE);
	});

	it("refuses an analysis record that was changed, even when its folder is rewritten to point elsewhere", async () => {
		const { review, tamper, refusal, analysis, cwd } = await setup();
		await review("pass");
		await tamper(analysis.runId, (raw) => {
			raw.resultDir = join(cwd, "somewhere-else");
		});
		const message = await refusal();
		expect(message).toContain("the analysis work that produced this file cannot be verified");
		expect(message).toContain("have the analysis bot produce the result again");
	});

	it("does not re-sign a changed record on a later host write", async () => {
		const { review, tamper, bots } = await setup();
		const run = await review("issue");
		await tamper(run.runId, (raw) => {
			if (raw.report) raw.report.verdict = "pass";
		});
		await bots.handoffs.markGateReference({ runId: run.runId, ref: "later-write" });
		expect((await bots.handoffs.get(run.runId))?.signatureValid).toBe(false);
	});
});

const UNRECORDED = "Drone has no record of the analysis work for that folder";

describe("a results folder whose record is gone, swapped or broken (T666 review: fail closed)", () => {
	it.each([
		["the analysis record file is deleted", "file"],
		["the whole record folder is deleted", "folder"],
		["the analysis record no longer parses", "corrupt"],
		["the analysis record gets an extra field", "extra"],
	] as const)("refuses when %s", async (_label, how) => {
		const { review, refusal, recordFile, analysis, agentDir, tamper } = await setup();
		await review("pass");
		if (how === "file") await rm(recordFile(analysis.runId));
		if (how === "folder") await rm(join(agentDir, "drone", HANDOFFS_DIR), { recursive: true });
		if (how === "corrupt") await writeFile(recordFile(analysis.runId), "{not json");
		if (how === "extra") await tamper(analysis.runId, (raw) => Object.assign(raw, { extra: 1 }));
		const message = await refusal();
		expect(message).toContain(UNRECORDED);
		expect(message).toContain("have the analysis bot produce the result again");
		expect(message).not.toContain("Next step: hand these files to the review bot");
	});

	it("refuses a results-shaped folder the model made itself, or one named after a review run", async () => {
		const { review, refusal, cwd } = await setup();
		const reviewRun = await review("pass");
		for (const id of [randomUUID(), reviewRun.runId]) {
			const dir = join(cwd, "analysis-results", id);
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, "made-up.tsv"), "gene\n");
			expect(await refusal([join(dir, "made-up.tsv")])).toContain(UNRECORDED);
		}
	});

	it("refuses another analysis' signed record copied over this analysis' file name, also after a restart", async () => {
		const { review, refusal, recordFile, analysis, work, find, agentDir, keychain, root } = await setup();
		await review("pass");
		const other = await work(find("analysis"));
		await other.finish();
		await copyFile(recordFile(other.runId), recordFile(analysis.runId));
		expect(await refusal()).toContain("the analysis work that produced this file cannot be verified");
		// A restarted host has no memory of the latest signatures: the file name must still match the record.
		const restarted = new BotRuntime({
			agentDir: () => agentDir,
			bundled: () => SHIPPED_BOTS,
			keyProtector: () => keychain ?? undefined,
			keyDir: () => join(root, "user-data"),
		});
		expect((await restarted.handoffs.get(other.runId))?.signatureValid).toBe(true);
		expect((await restarted.handoffs.get(analysis.runId))?.signatureValid).toBe(false);
	});

	it("refuses an earlier, validly signed version of the same review put back (replay)", async () => {
		const { refusal, recordFile, find, work, cwd, table, root } = await setup();
		const files = await reviewFilesFor(find("review"), [table], { cwd, roots: [] });
		const run = await work(find("review"), files ? { reviewFiles: files } : {});
		await run.submit(passReport(table, "pass"));
		const saved = join(root, "saved-pass.json");
		await copyFile(recordFile(run.runId), saved);
		await run.submit(passReport(table, "issue"));
		await run.finish();
		await copyFile(saved, recordFile(run.runId));
		expect(await refusal()).toContain(UNVERIFIABLE);
	});
});

it("never lets the key (or its hash) reach logs, handoff files, IPC results or model-visible text", async () => {
	const host = await signedGate();
	cleanups.push(host.cleanup);
	const logDir = join(host.root, "logs");
	initLogging(logDir, "debug");
	const visible: string[] = [];
	const { review, refusal, deliver, table, bots, analysis, keychain } = host;
	visible.push(await refusal());
	const outcome = await (await review("issue")).record();
	visible.push(JSON.stringify(outcome), await refusal());
	await review("pass");
	visible.push(JSON.stringify(await deliver([{ path: table }])));
	visible.push(JSON.stringify(await bots.handoffs.list({ parentSessionId: "main-session" })));
	visible.push(JSON.stringify(await bots.handoffs.get(analysis.runId)));
	const dir = join(host.agentDir, "drone", HANDOFFS_DIR);
	for (const name of await readdir(dir)) visible.push(await readFile(join(dir, name), "utf8"));
	for (const name of await readdir(logDir)) visible.push(await readFile(join(logDir, name), "utf8"));
	if (!keychain) throw new Error("the fixture has a keychain");
	const needles = keyLeakNeedles(keychain);
	const raw = Buffer.from(keychain.sealed[0] ?? "", "base64");
	needles.push(createHash("sha256").update(raw).digest("hex"));
	expect(needles.length).toBeGreaterThanOrEqual(4);
	const haystack = visible.join("\n");
	expect(haystack.length).toBeGreaterThan(1000);
	for (const needle of needles) expect(haystack).not.toContain(needle);
	await rm(logDir, { recursive: true, force: true });
});
