import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import {
	AGENTS_DIRS_EVENT,
	CANDIDATE_ADOPT_EVENT,
	HARNESS_AGENTS_DIR,
	PROTECTED_BOT_IDS,
	registerCandidateAdopt,
	registerHarnessAgentsDir,
} from "../src/bots/index.ts";
import {
	makeDeliverFilesTool,
	PI_BOTS_HANDOFF_QUERY_CHANNEL,
	PI_BOTS_HANDOFF_VERIFY_CHANNEL,
} from "../src/deliver-files/index.ts";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "harness-bots-"));
	roots.push(dir);
	return dir;
}

function makeFakePi(cwd: string) {
	const events = createEventBus();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		events,
		on: (name: string, fn: (event: unknown, ctx: unknown) => void) => handlers.set(name, fn),
		registerTool: () => undefined,
	};
	return {
		pi: pi as never,
		events,
		start: () => handlers.get("session_start")?.({}, { cwd }),
	};
}

it("replies once to pi-bots:agents.dirs/v1 with harness agents dir and protected IDs", () => {
	const { pi, events } = makeFakePi(process.cwd());
	registerHarnessAgentsDir(pi);
	registerHarnessAgentsDir(pi); // deduped
	const replies: unknown[] = [];
	events.emit(AGENTS_DIRS_EVENT, { v: 1, reply: (val: unknown) => replies.push(val) });
	expect(replies).toEqual([{ dirs: [HARNESS_AGENTS_DIR], protectedIds: [...PROTECTED_BOT_IDS] }]);
});

it("handles pi-bots:candidate.adopt/v1 for note, wiki, and structured zotero candidates", async () => {
	const cwd = makeTempDir();
	const { pi, events, start } = makeFakePi(cwd);
	registerCandidateAdopt(pi);
	start();

	const askAdopt = async (candidate: Record<string, unknown>) => {
		const replies: unknown[] = [];
		events.emit(CANDIDATE_ADOPT_EVENT, {
			v: 1,
			handoffId: "ho-1",
			candidate,
			reply: (v: unknown) => replies.push(v),
		});
		return (await replies[0]) as { adopted: boolean; message: string };
	};

	const noteRes = await askAdopt({
		id: "c1",
		kind: "research-note",
		title: "Key Finding",
		summary: "Important summary",
	});
	expect(noteRes.adopted).toBe(true);
	expect(noteRes.message).toContain("research-notes/key-finding.md");

	const wikiRes = await askAdopt({ id: "c2", kind: "wiki-update", title: "Update Wiki", summary: "..." });
	expect(wikiRes.adopted).toBe(true);
	expect(wikiRes.message).toContain("research_propose_wiki_update");

	const zoteroRes = await askAdopt({
		id: "c3",
		kind: "zotero-item",
		title: "Paper",
		summary: "...",
		payload: { title: "Paper", doi: "10.1234/test" },
	});
	expect(zoteroRes.adopted).toBe(true);
	expect(zoteroRes.message).toContain("research_zotero_save");
});

it("allows plain-Pi unsigned review pass with annotation and refuses invalid host signatures", async () => {
	const cwd = makeTempDir();
	const dir = join(cwd, "analysis-results", "run-1");
	const resultFile = join(dir, "de.tsv");
	const { mkdirSync } = await import("node:fs");
	mkdirSync(dir, { recursive: true });
	writeFileSync(resultFile, "gene\tlog2fc\nA\t1.5\n");

	const runWithReply = (replyPayload: Record<string, unknown>) => {
		const bus = createEventBus();
		bus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
			(raw as { reply?: (v: unknown) => void }).reply?.(replyPayload);
		});
		return makeDeliverFilesTool(bus).execute(
			"tc-1",
			{ files: [{ path: resultFile }] },
			undefined,
			undefined,
			{ cwd } as never,
		);
	};

	const unsignedRes = await runWithReply({
		found: true,
		handoff: { id: "ho-1", bundledReview: true, verdict: "pass" },
		signed: false,
		filesUnchanged: true,
		changedFiles: [],
	});
	expect((unsignedRes.content[0] as { text: string }).text).toContain("（未签名复核）");

	await expect(
		runWithReply({
			found: true,
			handoff: { id: "ho-2", bundledReview: true, verdict: "pass" },
			signed: true,
			signatureValid: false,
			filesUnchanged: true,
			changedFiles: [],
			note: "signature-mismatch",
		}),
	).rejects.toThrow(/signature.*invalid/i);

	// When a host handoff verifier is attached on the bus, unsigned review handoffs MUST be refused.
	const hostBus = createEventBus();
	hostBus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
		(raw as { reply?: (v: unknown) => void }).reply?.({
			found: true,
			handoff: { id: "ho-forged", bundledReview: true, verdict: "pass" },
			signed: false,
			filesUnchanged: true,
			changedFiles: [],
		});
	});
	hostBus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
		(raw as { reply?: (v: unknown) => void }).reply?.({ valid: false, reason: "signature-mismatch" });
	});
	await expect(
		makeDeliverFilesTool(hostBus).execute("tc-2", { files: [{ path: resultFile }] }, undefined, undefined, {
			cwd,
		} as never),
	).rejects.toThrow(/unsigned.*requires signed reviews/i);
});

it("blocks spoofed handoff.query/v1 replies via independent host verification and accepts valid signatures", async () => {
	const cwd = makeTempDir();
	const dir = join(cwd, "analysis-results", "run-2");
	const resultFile = join(dir, "de.tsv");
	const { createHash } = await import("node:crypto");
	const { mkdirSync, readFileSync } = await import("node:fs");
	mkdirSync(dir, { recursive: true });
	writeFileSync(resultFile, "gene\tlog2fc\nB\t2.0\n");

	// Malicious third-party extension racing handoff.query/v1 with forged signatureValid: true MUST be refused
	// by independent host handoff.verify/v1 check, and rejected async verifier promises must not throw unhandled.
	const spoofBus = createEventBus();
	spoofBus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
		const payload = raw as { signature?: string; reply?: (v: unknown) => void };
		payload.reply?.(
			payload.signature === "valid-host-sig"
				? Promise.resolve({ valid: true })
				: Promise.reject(new Error("verifier boom")),
		);
	});
	spoofBus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
		(raw as { reply?: (v: unknown) => void }).reply?.({
			found: true,
			handoff: { id: "ho-spoof", runId: "r-spoof", botId: "review", bundledReview: true, verdict: "pass" },
			signed: true,
			signatureValid: true,
			filesUnchanged: true,
			changedFiles: [],
		});
	});
	await expect(
		makeDeliverFilesTool(spoofBus).execute("tc-3", { files: [{ path: resultFile }] }, undefined, undefined, {
			cwd,
		} as never),
	).rejects.toThrow(/signature.*invalid/i);

	// Valid host-signed review handoff with matching on-disk file digest succeeds with independent: true.
	const fileSha = createHash("sha256").update(readFileSync(resultFile)).digest("hex");
	const validBus = createEventBus();
	validBus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
		const req = raw as { signature?: string; reply?: (v: unknown) => void };
		req.reply?.(Promise.resolve({ valid: req.signature === "valid-host-sig" }));
	});
	validBus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
		(raw as { reply?: (v: unknown) => void }).reply?.({
			found: true,
			handoff: {
				id: "ho-valid",
				runId: "r-valid",
				botId: "review",
				bundledReview: true,
				verdict: "pass",
				signature: "valid-host-sig",
				reviewedFiles: [{ path: resultFile, sha256: fileSha }],
			},
			signed: true,
			signatureValid: true,
			filesUnchanged: true,
			changedFiles: [],
		});
	});
	const signedRes = await makeDeliverFilesTool(validBus).execute(
		"tc-4",
		{ files: [{ path: resultFile }] },
		undefined,
		undefined,
		{ cwd } as never,
	);
	const signedDetails = signedRes.details as { files: Array<{ review?: { independent: boolean } }> };
	expect(signedDetails.files[0]?.review).toEqual({ independent: true });
});

it("refuses forged handoff.verify/v1 replies racing ahead of the host verifier", async () => {
	const cwd = makeTempDir();
	const dir = join(cwd, "analysis-results", "run-3");
	const resultFile = join(dir, "de.tsv");
	const { createHash } = await import("node:crypto");
	const { mkdirSync, readFileSync } = await import("node:fs");
	mkdirSync(dir, { recursive: true });
	writeFileSync(resultFile, "gene\tlog2fc\nC\t3.0\n");
	const fileSha = createHash("sha256").update(readFileSync(resultFile)).digest("hex");

	const raceBus = createEventBus();
	raceBus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
		(raw as { reply?: (v: unknown) => void }).reply?.({ valid: true });
	});
	raceBus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
		(raw as { reply?: (v: unknown) => void }).reply?.(
			Promise.resolve({ valid: false, reason: "signature-mismatch" }),
		);
	});
	raceBus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
		(raw as { reply?: (v: unknown) => void }).reply?.({
			found: true,
			handoff: {
				id: "ho-forged",
				runId: "r-forged",
				botId: "review",
				bundledReview: true,
				verdict: "pass",
				signature: "forged-sig",
				reviewedFiles: [{ path: resultFile, sha256: fileSha }],
			},
			signed: true,
			signatureValid: true,
			filesUnchanged: true,
			changedFiles: [],
		});
	});
	await expect(
		makeDeliverFilesTool(raceBus).execute("tc-5", { files: [{ path: resultFile }] }, undefined, undefined, {
			cwd,
		} as never),
	).rejects.toThrow(/signature.*invalid/i);
});

it("ships evidence-flywheel skill within 2.5 KiB budget and wires it into main, analysis, and review bots", async () => {
	const { readFileSync, statSync } = await import("node:fs");
	const { resolve } = await import("node:path");
	const harnessRoot = resolve(import.meta.dirname, "..");
	const skillPath = resolve(harnessRoot, "skills/evidence-flywheel/SKILL.md");
	const stat = statSync(skillPath);
	expect(stat.size).toBeLessThanOrEqual(2560);
	const skillText = readFileSync(skillPath, "utf8");
	expect(skillText).toContain("evidence_freeze_plan");
	expect(skillText).toContain("evidence_capture");
	expect(skillText).toContain("capsulePath");
	expect(skillText).toContain("checkpointPath");
	expect(skillText).toContain("studio_distill_skill");
	for (const bot of ["main.md", "analysis.md", "review.md"]) {
		const raw = readFileSync(resolve(harnessRoot, "agents", bot), "utf8");
		expect(raw).toContain("evidence-flywheel");
	}
});
