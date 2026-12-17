import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadAllPlans } from "./research-plans";

const cleanupDirs: string[] = [];

afterEach(() => {
	for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeLedger(ledger: Record<string, unknown>): string {
	const root = mkdtempSync(join(tmpdir(), "drone-rt-blind-"));
	cleanupDirs.push(root);
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	writeFileSync(join(agentDir, "pi-bots", "plans-ledger.json"), JSON.stringify({ version: 1, ...ledger }));
	return agentDir;
}

const PLAN = { p1: { planId: "p1", title: "Blind", status: "active" } };

it("keeps an isolated JSONL ticket whose empty ticketId shadows id, and hides its drafts and child session", async () => {
	const agentDir = writeLedger({
		plans: PLAN,
		tickets: [
			{
				ticketId: "",
				id: "T-ISO",
				planId: "p1",
				status: "running",
				blindVisibility: "isolated",
				assigneeBotId: "",
				botId: "m-z",
				childSessionId: "S-SECRET",
			},
		],
		members: [
			{
				memberId: "m-z",
				planId: "p1",
				status: "working",
				currentTicketId: "T-ISO",
				childSessionId: "S-SECRET",
			},
		],
		boardPosts: [{ seq: 1, planId: "p1", authorId: "m-y", ticketId: "T-ISO", text: "LEAK-R2" }],
	});

	const [plan] = await loadAllPlans(agentDir);
	expect(plan?.tickets.map((t) => t.id)).toEqual(["T-ISO"]);
	expect(plan?.tickets[0]?.childSessionId).toBeUndefined();
	expect(plan?.boardPosts ?? []).toEqual([]);
	expect(plan?.redactedBoardPostCount).toBe(1);
	const dumped = JSON.stringify(plan);
	expect(dumped).not.toContain("S-SECRET");
	expect(dumped).not.toContain("LEAK-R2");
});

it("fail-closes even when a raw isolated ticket cannot be projected (no usable id)", async () => {
	const agentDir = writeLedger({
		plans: PLAN,
		tickets: [
			{
				ticketId: "",
				id: "",
				planId: "p1",
				status: "running",
				blindVisibility: "isolated",
				botId: "m-z",
				childSessionId: "S-SECRET",
			},
		],
		members: [{ memberId: "m-z", planId: "p1", status: "working", childSessionId: "S-SECRET" }],
		boardPosts: [{ seq: 1, planId: "p1", authorId: "m-z", text: "LEAK-NOID" }],
	});

	const [plan] = await loadAllPlans(agentDir);
	expect(plan?.redactedBoardPostCount).toBe(1);
	const dumped = JSON.stringify(plan);
	expect(dumped).not.toContain("S-SECRET");
	expect(dumped).not.toContain("LEAK-NOID");
});

it("hides ticketless posts from an active blind reviewer until the ticket is done", async () => {
	const ledger = (status: string): Record<string, unknown> => ({
		plans: PLAN,
		tickets: [{ ticketId: "T-ISO", planId: "p1", status, blindVisibility: "isolated", assigneeBotId: "m-a" }],
		members: [],
		boardPosts: [
			{ seq: 1, planId: "p1", authorId: "m-a", text: "DRAFT-M1" },
			{ seq: 2, planId: "p1", authorId: "M-A ", text: "DRAFT-M1-CASE" },
			{ seq: 3, planId: "p1", authorId: "m-other", text: "PUBLIC" },
		],
	});

	const [active] = await loadAllPlans(writeLedger(ledger("running")));
	expect(active?.redactedBoardPostCount).toBe(2);
	expect(active?.boardPosts?.map((p) => p.text)).toEqual(["PUBLIC"]);

	const [done] = await loadAllPlans(writeLedger(ledger("done")));
	expect(done?.redactedBoardPostCount).toBe(0);
	expect(done?.boardPosts?.map((p) => p.text)).toEqual(["DRAFT-M1", "DRAFT-M1-CASE", "PUBLIC"]);
});
