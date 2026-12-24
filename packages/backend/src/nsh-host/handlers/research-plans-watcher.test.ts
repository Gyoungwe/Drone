import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import type { DroneEvent, ResearchPlanUpdatedEvent } from "../types";
import { loadAllPlans } from "./research-plans";
import { createResearchPlansWatcher } from "./research-plans-watcher";

const tempDirs: string[] = [];
const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempRoot(prefix: string): { root: string; agentDir: string; storeDir: string } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const storeDir = join(agentDir, "pi-bots");
	mkdirSync(agentDir, { recursive: true });
	return { root, agentDir, storeDir };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function createSwarmSchema(db: DatabaseSync): void {
	db.exec(`
		PRAGMA journal_mode=WAL;
		CREATE TABLE plans (
			plan_id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, title TEXT NOT NULL, plan_hash TEXT NOT NULL,
			status TEXT NOT NULL, root_budget_limit REAL NOT NULL, root_budget_used REAL NOT NULL,
			project_dir TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE TABLE tickets (
			plan_id TEXT NOT NULL, ticket_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
			rework_round INTEGER NOT NULL, max_rework_rounds INTEGER NOT NULL, blind_visibility TEXT NOT NULL,
			tainted INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
			PRIMARY KEY (plan_id, ticket_id)
		);
		CREATE TABLE swarm_members (
			plan_id TEXT NOT NULL, member_id TEXT NOT NULL, display_name TEXT NOT NULL, role_summary TEXT NOT NULL,
			brief TEXT NOT NULL, ephemeral INTEGER NOT NULL, preset_bot_id TEXT, status TEXT NOT NULL,
			model TEXT, current_ticket_id TEXT, child_session_id TEXT, spawned_at TEXT NOT NULL,
			updated_at TEXT NOT NULL, stopped_at TEXT, payload_json TEXT, PRIMARY KEY (plan_id, member_id)
		);
		CREATE TABLE swarm_board_posts (
			plan_id TEXT NOT NULL, seq INTEGER NOT NULL, author_id TEXT NOT NULL, author_name TEXT,
			kind TEXT NOT NULL, ticket_id TEXT, isolated INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL,
			created_at TEXT NOT NULL, payload_json TEXT, PRIMARY KEY (plan_id, seq)
		);
	`);
}

function insertSwarmMembers(db: DatabaseSync): void {
	const insertMember = db.prepare(
		"INSERT INTO swarm_members VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	insertMember.run(
		"plan-live",
		"m-blind",
		"Blind Reviewer",
		"R".repeat(250),
		"B".repeat(2500),
		1,
		null,
		"working",
		"gpt-5",
		"T-ISO",
		"secret-blind-session",
		"2026-12-17T01:01:00Z",
		"2026-12-17T01:02:00Z",
		null,
		JSON.stringify({ capabilities: { exec: true, egress: false } }),
	);
	insertMember.run(
		"plan-live",
		"m-done",
		"Revealed Worker",
		"Completed audit",
		"Audit done",
		1,
		null,
		"done",
		"claude-4",
		"T-DONE",
		"visible-child-session",
		"2026-12-17T01:01:30Z",
		"2026-12-17T01:03:00Z",
		"2026-12-17T01:03:00Z",
		JSON.stringify({ capabilities: { exec: false, egress: true } }),
	);
}

const SWARM_SQLITE_POSTS: ReadonlyArray<readonly (string | number | null)[]> = [
	[
		"plan-live",
		1,
		"coordinator",
		"Coordinator",
		"brief",
		null,
		0,
		`Kickoff\x1b[31m\u202e ${"x".repeat(4100)}`,
		"2026-12-17T01:01:00Z",
		JSON.stringify({
			targetIds: ["m-blind", "m-done"],
			artifacts: [{ path: "plan.md", sha256: "1".repeat(64) }],
		}),
	],
	[
		"plan-live",
		2,
		"m-blind",
		"Blind Reviewer",
		"review",
		"T-ISO",
		0,
		"SECRET_BY_TICKET_ID",
		"2026-12-17T01:02:00Z",
		null,
	],
	[
		"plan-live",
		3,
		"m-blind",
		"Blind Reviewer",
		"review",
		null,
		1,
		"SECRET_ISOLATED_NO_TICKET",
		"2026-12-17T01:02:10Z",
		null,
	],
	[
		"plan-live",
		4,
		"m-blind",
		"Blind Reviewer",
		"review",
		"T-UNKNOWN",
		1,
		"SECRET_ISOLATED_UNKNOWN_TICKET",
		"2026-12-17T01:02:20Z",
		null,
	],
	[
		"plan-live",
		5,
		"m-done",
		"Revealed Worker",
		"review",
		"T-DONE",
		1,
		"REVEALED_AFTER_DONE",
		"2026-12-17T01:03:00Z",
		null,
	],
];

function insertSwarmPosts(db: DatabaseSync): void {
	const insertPost = db.prepare("INSERT INTO swarm_board_posts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
	for (const row of SWARM_SQLITE_POSTS) insertPost.run(...row);
}

function insertSwarmMembersAndPosts(db: DatabaseSync): void {
	insertSwarmMembers(db);
	insertSwarmPosts(db);
}

function seedSwarmSqlite(dbPath: string, projectDir: string): void {
	const db = new DatabaseSync(dbPath);
	try {
		createSwarmSchema(db);
		db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"plan-live",
			"swarm-live",
			"Live Swarm Plan",
			"a".repeat(64),
			"active",
			10000,
			500,
			projectDir,
			"2026-12-17T01:00:00Z",
			"2026-12-17T01:05:00Z",
		);
		const insertTicket = db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		insertTicket.run(
			"plan-live",
			"T-ISO",
			"blind_review",
			"running",
			0,
			2,
			"isolated",
			0,
			JSON.stringify({ ticketId: "T-ISO", title: "Blind audit", deps: [] }),
			"2026-12-17T01:01:00Z",
			"2026-12-17T01:02:00Z",
		);
		insertTicket.run(
			"plan-live",
			"T-DONE",
			"blind_review",
			"done",
			0,
			2,
			"isolated",
			0,
			JSON.stringify({ ticketId: "T-DONE", title: "Revealed audit", deps: [] }),
			"2026-12-17T01:01:00Z",
			"2026-12-17T01:03:00Z",
		);
		insertSwarmMembersAndPosts(db);
	} finally {
		db.close();
	}
}

function makeUpdatedJsonLedger(root: string) {
	return {
		version: 1,
		plans: {
			"plan-1": {
				planId: "plan-1",
				title: "Watch Target",
				projectDir: root,
				status: "active",
				createdAt: "2026-12-17T01:00:00Z",
				updatedAt: "2026-12-17T01:00:00Z",
			},
		},
		tickets: [
			{
				ticketId: "T-BLIND",
				planId: "plan-1",
				kind: "blind_review",
				status: "running",
				blindVisibility: "isolated",
			},
		],
		members: [
			{
				memberId: "m-1",
				planId: "plan-1",
				displayName: "Ephemeral Analyst",
				roleSummary: "Stats",
				brief: "Analyze",
				ephemeral: true,
				status: "working",
				currentTicketId: "T-BLIND",
				childSessionId: "secret-sub-1",
			},
		],
		boardPosts: [
			{ seq: 1, planId: "plan-1", authorId: "coordinator", kind: "progress", text: "Visible\x00 update" },
			{ seq: 2, planId: "plan-1", authorId: "m-1", kind: "review", ticketId: "T-BLIND", text: "SECRET_POST" },
		],
	};
}

it("projects sqlite swarm_members and swarm_board_posts with fail-closed blind-review redaction", async () => {
	const { root, agentDir, storeDir } = makeTempRoot("drone-swarm-sqlite-");
	mkdirSync(storeDir, { recursive: true });
	seedSwarmSqlite(join(storeDir, "plans.sqlite"), root);

	const plans = await loadAllPlans(agentDir);
	expect(plans).toHaveLength(1);
	const plan = plans[0];
	expect(plan?.members).toHaveLength(2);
	const blindMember = plan?.members?.find((m) => m.memberId === "m-blind");
	expect(blindMember?.childSessionId).toBeUndefined();
	expect(blindMember?.roleSummary).toHaveLength(200);
	expect(blindMember?.brief).toHaveLength(2000);
	expect(blindMember?.capabilities).toEqual({ exec: true, egress: false });
	expect(plan?.members?.find((m) => m.memberId === "m-done")?.childSessionId).toBe("visible-child-session");

	expect(plan?.redactedBoardPostCount).toBe(3);
	expect(plan?.boardPosts?.map((p) => p.seq)).toEqual([1, 5]);
	expect(plan?.boardPosts?.[0]?.text).toHaveLength(4000);
	expect(plan?.boardPosts?.[0]?.text).not.toContain("\x1b");
	expect(plan?.boardPosts?.[0]?.text).not.toContain("\u202e");
	expect(plan?.boardPosts?.[0]?.artifacts).toEqual([{ path: "plan.md", sha256: "1".repeat(64) }]);
	expect(plan?.boardPosts?.[1]?.text).toBe("REVEALED_AFTER_DONE");
	const serialized = JSON.stringify(plan);
	for (const leaked of [
		"secret-blind-session",
		"SECRET_BY_TICKET_ID",
		"SECRET_ISOLATED_NO_TICKET",
		"SECRET_ISOLATED_UNKNOWN_TICKET",
	]) {
		expect(serialized).not.toContain(leaked);
	}
});

it("emits debounced researchPlan.updated events on JSONL changes and deduplicates identical snapshots", async () => {
	const { root, agentDir, storeDir } = makeTempRoot("drone-swarm-watch-");
	mkdirSync(storeDir, { recursive: true });
	const ledgerPath = join(storeDir, "plans-ledger.json");
	const baseLedger = { ...makeUpdatedJsonLedger(root), tickets: [], members: [], boardPosts: [] };
	writeFileSync(ledgerPath, JSON.stringify(baseLedger));

	const events: ResearchPlanUpdatedEvent[] = [];
	const watcher = createResearchPlansWatcher({
		agentDir,
		debounceMs: 30,
		emitEvent: (ev: DroneEvent) => {
			if (ev.type === "researchPlan.updated") events.push(ev);
		},
	});
	watcher.start();
	try {
		await new Promise((r) => setTimeout(r, 80));
		writeFileSync(ledgerPath, JSON.stringify(baseLedger));
		await new Promise((r) => setTimeout(r, 100));
		expect(events).toHaveLength(0);

		writeFileSync(ledgerPath, JSON.stringify(makeUpdatedJsonLedger(root)));
		await waitForCondition(() => events.length === 1);
		expect(events[0]?.planId).toBe("plan-1");
		expect(events[0]?.plan.members?.[0]?.childSessionId).toBeUndefined();
		expect(events[0]?.plan.boardPosts?.[0]?.text).toBe("Visible update");
		expect(events[0]?.plan.redactedBoardPostCount).toBe(1);
		expect(JSON.stringify(events[0])).not.toContain("SECRET_POST");
	} finally {
		watcher.stop();
	}

	writeFileSync(
		ledgerPath,
		JSON.stringify({
			...baseLedger,
			plans: { "plan-1": { ...baseLedger.plans["plan-1"], status: "completed" } },
		}),
	);
	await new Promise((r) => setTimeout(r, 100));
	expect(events).toHaveLength(1);
});

it("refuses symlinked pi-bots directory and does not create missing pi-bots directory", async () => {
	const { root, agentDir, storeDir } = makeTempRoot("drone-swarm-symlink-");
	const events: DroneEvent[] = [];
	const watcher = createResearchPlansWatcher({
		agentDir,
		debounceMs: 25,
		emitEvent: (ev) => events.push(ev),
	});
	watcher.start();
	expect(existsSync(storeDir)).toBe(false);
	watcher.stop();

	const outside = join(root, "outside");
	mkdirSync(outside, { recursive: true });
	symlinkSync(outside, storeDir, DIR_LINK_TYPE);
	const symlinkWatcher = createResearchPlansWatcher({
		agentDir,
		debounceMs: 25,
		emitEvent: (ev) => events.push(ev),
	});
	symlinkWatcher.start();
	writeFileSync(
		join(outside, "plans-ledger.json"),
		JSON.stringify({ plans: { evil: { planId: "evil", title: "Evil", status: "active" } } }),
	);
	await new Promise((r) => setTimeout(r, 100));
	symlinkWatcher.stop();
	expect(events).toHaveLength(0);
});
