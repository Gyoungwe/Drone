import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { afterEach, expect, it } from "vitest";
import { startNshHostDaemon } from "../daemon";
import { PROTOCOL_VERSION } from "../protocol";
import { createNshRouter } from "../router";
import type { DroneEvent, NshHostContext, ResearchPlanSnapshot, ResearchPlanUpdatedEvent } from "../types";
import { isInsideDir, loadAllPlans, resolveSafeDir } from "./research-plans";
import { createResearchPlansWatcher } from "./research-plans-watcher";

const cleanupDirs: string[] = [];
const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

it("rejects traversal and symlink escapes for legacy run association", () => {
	const root = makeRoot("drone-runs-");
	const runs = join(root, ".drone-runs");
	mkdirSync(runs, { recursive: true });
	expect(isInsideDir(runs, join(runs, "../outside"))).toBe(false);
	const outside = makeRoot("drone-outside-");
	const link = join(runs, "plan-link");
	try {
		symlinkSync(outside, link, LINK_TYPE);
	} catch {
		return;
	}
	expect(resolveSafeDir(link)).toBeNull();
});

it("associates legacy plans only with a direct .drone-runs/<planId> child", async () => {
	const root = makeRoot("drone-legacy-");
	const [agentDir, project] = [join(root, "agent"), join(root, "project")];
	const runs = join(project, ".drone-runs");
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	mkdirSync(join(runs, "legit"), { recursive: true });
	mkdirSync(join(runs, "nested", "deep"), { recursive: true });
	const ids = ["legit", ".", "nested/deep", "../project", "missing"];
	const plans = Object.fromEntries(
		ids.map((planId) => [planId, { planId, title: planId, status: "active" }]),
	);
	writeFileSync(join(agentDir, "pi-bots", "plans-ledger.json"), JSON.stringify({ version: 1, plans }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: project,
		workspaceRoots: new Set([project]),
		emitEvent: () => undefined,
	};
	const { plans: listed } = (await createNshRouter(ctx).invoke("researchPlans.list", [
		{ projectDir: project },
	])) as { plans: ResearchPlanSnapshot[] };
	expect(listed.map((plan) => plan.planId)).toEqual(["legit"]);
});

afterEach(() => {
	for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRoot(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanupDirs.push(dir);
	return dir;
}

async function waitUntil(check: () => boolean, timeoutMs = 3000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function createMinimalPiBotsSchema(db: DatabaseSync): void {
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
			plan_id TEXT NOT NULL, member_id TEXT NOT NULL, status TEXT NOT NULL, ephemeral INTEGER NOT NULL,
			payload_json TEXT NOT NULL, spawned_at TEXT NOT NULL, updated_at TEXT NOT NULL,
			PRIMARY KEY (plan_id, member_id)
		);
		CREATE TABLE swarm_board_posts (
			plan_id TEXT NOT NULL, seq INTEGER NOT NULL, author_id TEXT NOT NULL, kind TEXT NOT NULL,
			ticket_id TEXT, isolated INTEGER NOT NULL DEFAULT 0, payload_json TEXT NOT NULL,
			created_at TEXT NOT NULL, PRIMARY KEY (plan_id, seq)
		);
	`);
}

const RT_SQLITE_MEMBERS: ReadonlyArray<[string, Record<string, unknown>]> = [
	["m-case", { displayName: "Case", currentTicketId: " t-iso\u200b ", childSessionId: "SECRET_MEM_CASE" }],
	["m-assignee", { displayName: "Assignee", childSessionId: "SECRET_MEM_ASSIGNEE" }],
	["m-shared-sess", { displayName: "Shared", childSessionId: "secret-ticket-sess" }],
	["m-flag", { displayName: "Flag", isolated: "true", childSessionId: "SECRET_MEM_FLAG" }],
	["m-visible", { displayName: "Visible", currentTicketId: "T-DONE", childSessionId: "VISIBLE_DONE_SESS" }],
];

const RT_SQLITE_POSTS: ReadonlyArray<[number, string | null, number, Record<string, unknown>]> = [
	[1, "", 0, { ticketId: "T-ISO", text: "LEAK_EMPTY_COL" }],
	[2, "T-DONE", 1, { ticketId: "T-ISO", text: "LEAK_COL_PAY_ISO" }],
	[3, "T-DONE", 1, { ticketId: "T-UNKNOWN", text: "LEAK_COL_PAY_UNKNOWN" }],
	[4, "", 1, { ticketId: "T-DONE", text: "LEAK_BLANK_COL_DONE" }],
	[5, "t-iso", 0, { text: "LEAK_LOWERCASE" }],
	[6, " T-ISO\u200b ", 0, { text: "LEAK_ZWSP" }],
	[7, null, 0, { isolated: "true", text: "LEAK_STR_ISO" }],
	[8, "T-PAYLOAD-ISO", 0, { text: "LEAK_PAYLOAD_VIS" }],
	[9, "T-DONE", 1, { ticketId: "T-DONE", text: "LEGIT_REVEALED_DONE" }],
];

function seedMinimalPiBotsSqlite(dbPath: string, projectDir: string): void {
	const db = new DatabaseSync(dbPath);
	try {
		createMinimalPiBotsSchema(db);
		const ts = "2026-12-17T02:00:00Z";
		db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"plan-rt",
			"swarm-rt",
			"Red Team Blind Audit",
			"b".repeat(64),
			"active",
			1000,
			100,
			projectDir,
			ts,
			ts,
		);
		const insT = db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		const ticketRows: Array<[string, string, string, Record<string, unknown>]> = [
			[
				"T-ISO",
				"running",
				"isolated",
				{
					ticketId: "T-ISO",
					title: "Blind Ticket",
					assigneeBotId: "m-assignee",
					childSessionId: "secret-ticket-sess",
				},
			],
			["T-DONE", "done", "isolated", { ticketId: "T-DONE", title: "Done Blind Ticket" }],
			["T-PAYLOAD-ISO", "running", "revealed", { ticketId: "T-PAYLOAD-ISO", blindVisibility: "isolated" }],
		];
		for (const [id, st, vis, payload] of ticketRows) {
			insT.run("plan-rt", id, "blind_review", st, 0, 2, vis, 0, JSON.stringify(payload), ts, ts);
		}
		const insM = db.prepare("INSERT INTO swarm_members VALUES (?, ?, ?, ?, ?, ?, ?)");
		for (const [id, payload] of RT_SQLITE_MEMBERS) {
			insM.run("plan-rt", id, "working", 1, JSON.stringify(payload), ts, ts);
		}
		const insP = db.prepare("INSERT INTO swarm_board_posts VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
		for (const [seq, tid, iso, payload] of RT_SQLITE_POSTS) {
			insP.run("plan-rt", seq, "m-case", "review", tid, iso, JSON.stringify(payload), ts);
		}
	} finally {
		db.close();
	}
}

it("blocks SQLite blind-review bypasses across column/payload conflicts, case/zwsp, string isolated, and member cross-links", async () => {
	const root = makeRoot("drone-rt-sqlite-");
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	seedMinimalPiBotsSqlite(join(agentDir, "pi-bots", "plans.sqlite"), root);

	const [plan] = await loadAllPlans(agentDir);
	expect(plan?.redactedBoardPostCount).toBe(8);
	expect(plan?.boardPosts?.map((p) => p.seq)).toEqual([9]);
	expect(plan?.boardPosts?.[0]?.text).toBe("LEGIT_REVEALED_DONE");
	expect(plan?.members?.find((m) => m.memberId === "m-visible")?.childSessionId).toBe("VISIBLE_DONE_SESS");
	for (const hiddenId of ["m-case", "m-assignee", "m-shared-sess", "m-flag"]) {
		expect(plan?.members?.find((m) => m.memberId === hiddenId)?.childSessionId).toBeUndefined();
	}
	const dumped = JSON.stringify(plan);
	for (const secret of [
		"SECRET_MEM_CASE",
		"SECRET_MEM_ASSIGNEE",
		"secret-ticket-sess",
		"SECRET_MEM_FLAG",
		"LEAK_EMPTY_COL",
		"LEAK_COL_PAY_ISO",
		"LEAK_COL_PAY_UNKNOWN",
		"LEAK_BLANK_COL_DONE",
		"LEAK_LOWERCASE",
		"LEAK_ZWSP",
		"LEAK_STR_ISO",
		"LEAK_PAYLOAD_VIS",
	]) {
		expect(dumped).not.toContain(secret);
	}
});

it("blocks JSONL blind-review bypasses via case/zwsp, dual ticketId/ticket_id mismatch, and member session overlap", async () => {
	const root = makeRoot("drone-rt-jsonl-");
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	writeFileSync(
		join(agentDir, "pi-bots", "plans-ledger.json"),
		JSON.stringify({
			version: 1,
			plans: { p1: { planId: "p1", title: "JSONL Red Team", status: "active" } },
			tickets: [
				{
					ticketId: "T-ISO",
					planId: "p1",
					kind: "blind_review",
					status: "running",
					blindVisibility: " ISOLATED ",
					assigneeBotId: "m-owner",
					childSessionId: "sess-blind-99",
				},
				{
					ticketId: "T-DONE",
					planId: "p1",
					kind: "blind_review",
					status: "done",
					blindVisibility: "isolated",
				},
			],
			members: [
				{ memberId: "m-owner", planId: "p1", status: "working", childSessionId: "SECRET_OWNER_SESS" },
				{ memberId: "m-dup", planId: "p1", status: "working", childSessionId: "sess-blind-99" },
				{
					memberId: "m-dual",
					planId: "p1",
					status: "working",
					currentTicketId: "T-DONE",
					current_ticket_id: "t-iso",
					childSessionId: "SECRET_DUAL_SESS",
				},
			],
			boardPosts: [
				{ seq: 1, planId: "p1", authorId: "m-owner", ticketId: "t-iso\u200b", text: "SECRET_J1" },
				{
					seq: 2,
					planId: "p1",
					authorId: "m-owner",
					ticketId: "T-DONE",
					ticket_id: "T-ISO",
					isolated: true,
					text: "SECRET_J2",
				},
				{ seq: 3, planId: "p1", authorId: "m-owner", blindVisibility: "isolated", text: "SECRET_J3" },
				{ seq: 4, planId: "p1", authorId: "m-owner", ticketId: "T-DONE", isolated: "1", text: "OK_J4" },
			],
		}),
	);

	const [plan] = await loadAllPlans(agentDir);
	expect(plan?.redactedBoardPostCount).toBe(3);
	expect(plan?.boardPosts?.map((p) => p.text)).toEqual(["OK_J4"]);
	for (const m of plan?.members ?? []) expect(m.childSessionId).toBeUndefined();
	const dumped = JSON.stringify(plan);
	for (const s of [
		"SECRET_OWNER_SESS",
		"sess-blind-99",
		"SECRET_DUAL_SESS",
		"SECRET_J1",
		"SECRET_J2",
		"SECRET_J3",
	]) {
		expect(dumped).not.toContain(s);
	}
});

it("recovers from late agentDir/pi-bots creation, dir recreate, symlink swap, and truncated mid-write JSON", async () => {
	const root = makeRoot("drone-rt-watch-");
	const agentDir = join(root, "late-agent");
	const storeDir = join(agentDir, "pi-bots");
	const events: ResearchPlanUpdatedEvent[] = [];
	const watcher = createResearchPlansWatcher({
		agentDir,
		debounceMs: 25,
		retryMs: 40,
		emitEvent: (ev: DroneEvent) => {
			if (ev.type === "researchPlan.updated") events.push(ev);
		},
	});
	watcher.start();
	try {
		expect(existsSync(agentDir)).toBe(false);
		mkdirSync(storeDir, { recursive: true });
		const ledgerPath = join(storeDir, "plans-ledger.json");
		const v1 = JSON.stringify({ version: 1, plans: { p1: { planId: "p1", title: "V1", status: "active" } } });
		writeFileSync(ledgerPath, v1);
		await waitUntil(() => events.some((e) => e.plan.title === "V1"));
		const countAfterV1 = events.length;

		writeFileSync(ledgerPath, "{broken-partial-json");
		await new Promise((r) => setTimeout(r, 80));
		writeFileSync(ledgerPath, v1);
		await new Promise((r) => setTimeout(r, 100));
		expect(events).toHaveLength(countAfterV1);

		rmSync(storeDir, { recursive: true, force: true });
		await new Promise((r) => setTimeout(r, 70));
		mkdirSync(storeDir, { recursive: true });
		writeFileSync(
			ledgerPath,
			JSON.stringify({
				version: 1,
				plans: { p1: { planId: "p1", title: "V2_RECREATED", status: "active" } },
			}),
		);
		await waitUntil(() => events.some((e) => e.plan.title === "V2_RECREATED"));
		const countAfterV2 = events.length;

		const outside = join(root, "outside");
		mkdirSync(outside, { recursive: true });
		rmSync(storeDir, { recursive: true, force: true });
		symlinkSync(outside, storeDir, LINK_TYPE);
		writeFileSync(
			join(outside, "plans-ledger.json"),
			JSON.stringify({ version: 1, plans: { evil: { planId: "evil", title: "EVIL", status: "active" } } }),
		);
		await new Promise((r) => setTimeout(r, 120));
		expect(events).toHaveLength(countAfterV2);
	} finally {
		watcher.stop();
	}
});

it("wires realtime watcher in daemon for late pi-bots creation and stops cleanly on shutdown", async () => {
	const root = makeRoot("drone-rt-daemon-");
	const agentDir = join(root, "agent");
	const storeDir = join(agentDir, "pi-bots");
	mkdirSync(agentDir, { recursive: true });
	const input = new PassThrough();
	const output = new PassThrough();
	const chunks: string[] = [];
	output.on("data", (buf) => chunks.push(String(buf)));

	const daemon = await startNshHostDaemon({
		backend: {},
		agentDir,
		defaultCwd: root,
		stdio: { input, output },
		prewarm: false,
	});
	try {
		input.write(`${JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION })}\n`);
		await waitUntil(() => chunks.join("").includes('"type":"welcome"'));
		expect(existsSync(storeDir)).toBe(false);
		mkdirSync(storeDir, { recursive: true });
		writeFileSync(
			join(storeDir, "plans-ledger.json"),
			JSON.stringify({ version: 1, plans: { pd: { planId: "pd", title: "Daemon Live", status: "active" } } }),
		);
		await waitUntil(() => chunks.join("").includes("Daemon Live"));
	} finally {
		await daemon.shutdown();
	}
	const countAfterShutdown = chunks.length;
	writeFileSync(
		join(storeDir, "plans-ledger.json"),
		JSON.stringify({
			version: 1,
			plans: { pd: { planId: "pd", title: "After Shutdown", status: "completed" } },
		}),
	);
	await new Promise((r) => setTimeout(r, 250));
	expect(chunks.join("")).not.toContain("After Shutdown");
	expect(chunks.length).toBe(countAfterShutdown);
});
