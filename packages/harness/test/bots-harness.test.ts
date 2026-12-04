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
