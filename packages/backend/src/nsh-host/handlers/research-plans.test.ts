import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, ResearchPlanSnapshot } from "../types";
import { createResearchPlanHandlers } from "./research-plans";

const tempDirs: string[] = [];
const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function trySymlinkFile(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath, "file");
		return true;
	} catch (error) {
		if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false;
		throw error;
	}
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHostCtx(): { agentDir: string; cwd: string; ctx: NshHostContext } {
	const root = mkdtempSync(join(tmpdir(), "drone-plans-rpc-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
	};
	return { agentDir, cwd, ctx };
}

function makeFixtureTickets() {
	const paramTicket = {
		ticketId: "T3",
		planId: "plan-pbmc",
		kind: "param_card",
		status: "blocked",
		title: "Confirm scRNA parameters",
		botId: "literature",
		deps: ["T1", "T2"],
		artifactDigests: [{ path: "results/params.json", sha256: "b".repeat(64) }],
		reworkRound: 0,
		maxReworkRounds: 2,
		blindVisibility: "revealed",
		tainted: true,
		taintSources: ["paper.pdf"],
		pendingParamCard: {
			cardId: "card-1",
			studyId: "pbmc-2026",
			parameters: [
				{
					name: "resolution",
					paperValue: 0.8,
					localConventionValue: 0.5,
					selectedValue: 0.8,
					diffReasonCode: "paper_override",
					diffRationale: "Match paper clustering granularity",
					excerpt: { sourcePath: "paper.pdf", lineStart: 120, lineEnd: 128 },
				},
			],
		},
		updatedAt: "2026-12-16T01:05:00Z",
	};
	const blindDraftTicket = {
		ticketId: "T5",
		planId: "plan-pbmc",
		kind: "blind_review",
		status: "running",
		title: "Independent methodology blind review",
		botId: "review",
		deps: ["T4"],
		artifactDigests: [{ path: "drafts/secret-review.md", sha256: "c".repeat(64) }],
		childSessionId: "secret-blind-child-session",
		reworkRound: 0,
		maxReworkRounds: 2,
		blindVisibility: "isolated",
		tainted: false,
		taintSources: ["secret-draft-source.pdf"],
		frozenPlanRef: { planId: "draft-plan", planPath: "drafts/plan.json", planSha256: "e".repeat(64) },
		summary: "SECRET_BLIND_DRAFT_VERDICT",
		retryReason: "SECRET_RETRY_REASON",
		blockerReason: "SECRET_DRAFT_REASON",
		updatedAt: "2026-12-16T01:08:00Z",
	};
	return { paramTicket, blindDraftTicket };
}

function seedSqlitePlans(dbPath: string, projectDir: string) {
	const db = new DatabaseSync(dbPath);
	try {
		db.exec(`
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
		`);
		db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"plan-pbmc",
			"swarm-1",
			"PBMC scRNA-seq Replication",
			"a".repeat(64),
			"active",
			50000,
			12500,
			projectDir,
			"2026-12-16T01:00:00Z",
			"2026-12-16T01:10:00Z",
		);
		const { paramTicket, blindDraftTicket } = makeFixtureTickets();
		const insertTicket = db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		insertTicket.run(
			"plan-pbmc",
			"T3",
			"param_card",
			"blocked",
			0,
			2,
			"revealed",
			1,
			JSON.stringify(paramTicket),
			"2026-12-16T01:02:00Z",
			"2026-12-16T01:05:00Z",
		);
		insertTicket.run(
			"plan-pbmc",
			"T5",
			"blind_review",
			"running",
			0,
			2,
			"isolated",
			0,
			JSON.stringify(blindDraftTicket),
			"2026-12-16T01:06:00Z",
			"2026-12-16T01:08:00Z",
		);
	} finally {
		db.close();
	}
}

it("projects plans.sqlite readonly via NSH router and redacts isolated unfinished blind-review drafts", async () => {
	const { agentDir, cwd, ctx } = makeHostCtx();
	const dbPath = join(agentDir, "pi-bots", "plans.sqlite");
	seedSqlitePlans(dbPath, cwd);
	const mtimeBefore = statSync(dbPath).mtimeMs;

	const router = createNshRouter(ctx);
	const listed = (await router.invoke("researchPlans.list", [{ projectDir: cwd, status: "active" }])) as {
		plans: ResearchPlanSnapshot[];
	};
	expect(listed.plans).toHaveLength(1);
	expect(listed.plans[0]).toMatchObject({
		planId: "plan-pbmc",
		storageBackend: "sqlite",
		status: "active",
		rootBudgetUsed: 12500,
		rootBudgetLimit: 50000,
		members: [],
		boardPosts: [],
		redactedBoardPostCount: 0,
	});

	const fetched = (await router.invoke("researchPlans.get", [{ planId: "plan-pbmc" }])) as {
		plan: ResearchPlanSnapshot | null;
	};
	expect(fetched.plan?.tickets).toHaveLength(2);
	const t3 = fetched.plan?.tickets.find((t) => t.id === "T3");
	expect(t3?.pendingParamCard).toMatchObject({
		cardId: "card-1",
		studyId: "pbmc-2026",
		parameters: { resolution: 0.8 },
		excerptPointers: [{ path: "paper.pdf", lineStart: 120, lineEnd: 128 }],
		conventionDiffs: [{ key: "resolution", paperValue: "0.8", localValue: "0.5" }],
	});

	const t5 = fetched.plan?.tickets.find((t) => t.id === "T5");
	expect(t5?.blindVisibility).toBe("isolated");
	expect(t5?.artifactDigests).toEqual([]);
	expect(t5?.childSessionId).toBeUndefined();
	expect(t5?.taintSources).toEqual([]);
	expect(t5?.frozenPlanRef).toBeUndefined();
	expect(t5?.retryReason).toBeUndefined();
	expect(t5?.blockerReason).toBeUndefined();
	expect(JSON.stringify(t5)).not.toContain("SECRET_BLIND_DRAFT_VERDICT");
	expect(JSON.stringify(t5)).not.toContain("SECRET_DRAFT_REASON");
	expect(JSON.stringify(t5)).not.toContain("secret-blind-child-session");
	expect(statSync(dbPath).mtimeMs).toBe(mtimeBefore);
	// Opening a missing or closed WAL-mode sqlite must never pollute pi-bots/ with -wal/-shm.
	expect(readdirSync(join(agentDir, "pi-bots"))).toEqual(["plans.sqlite"]);
});

it("falls back to plans-ledger.json and stays backward-compatible when no ledger exists", async () => {
	const { agentDir, ctx } = makeHostCtx();
	const router = createNshRouter(ctx);
	expect(await router.invoke("researchPlans.list", [])).toEqual({ plans: [] });
	expect(await router.invoke("researchPlans.get", [{ planId: "missing" }])).toEqual({ plan: null });
	expect(readdirSync(join(agentDir, "pi-bots"))).toEqual([]);

	writeFileSync(
		join(agentDir, "pi-bots", "plans-ledger.json"),
		JSON.stringify({
			version: 1,
			plans: {
				"plan-json": {
					planId: "plan-json",
					title: "JSON Fallback Plan",
					status: "paused",
					rootBudgetLimit: 2000,
					rootBudgetUsed: 400,
					createdAt: "2026-12-16T02:00:00Z",
					updatedAt: "2026-12-16T02:05:00Z",
				},
			},
			tickets: {
				"plan-json\u0000T1": {
					ticketId: "T1",
					planId: "plan-json",
					kind: "blind_review",
					status: "done",
					title: "Completed blind review",
					deps: [],
					artifactDigests: [{ path: "review/final.md", sha256: "d".repeat(64) }],
					reworkRound: 1,
					maxReworkRounds: 2,
					blindVisibility: "isolated",
					tainted: false,
					taintSources: [],
					updatedAt: "2026-12-16T02:04:00Z",
				},
			},
		}),
	);

	const res = (await router.invoke("researchPlans.get", [{ planId: "plan-json" }])) as {
		plan: ResearchPlanSnapshot | null;
	};
	expect(res.plan).toMatchObject({
		planId: "plan-json",
		storageBackend: "jsonl",
		status: "blocked",
		members: [],
		boardPosts: [],
		redactedBoardPostCount: 0,
	});
	expect(res.plan?.tickets[0]?.artifactDigests).toEqual([
		{ path: "review/final.md", sha256: "d".repeat(64) },
	]);
});

it("rejects symlinked ledger files and supports injected readonly store delegation", async () => {
	const { agentDir, ctx } = makeHostCtx();
	const outside = mkdtempSync(join(tmpdir(), "drone-plans-outside-"));
	tempDirs.push(outside);
	const outsideLedger = join(outside, "evil.json");
	writeFileSync(
		outsideLedger,
		JSON.stringify({ version: 1, plans: { evil: { planId: "evil", title: "Evil", status: "active" } } }),
	);
	if (trySymlinkFile(outsideLedger, join(agentDir, "pi-bots", "plans-ledger.json"))) {
		const router = createNshRouter(ctx);
		expect(await router.invoke("researchPlans.list", [])).toEqual({ plans: [] });
	}
	const router = createNshRouter(ctx);
	await expect(router.invoke("researchPlans.get", [{}])).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

	const mockPlan: ResearchPlanSnapshot = {
		planId: "delegated-1",
		title: "Delegated Plan",
		status: "completed",
		storageBackend: "sqlite",
		rootBudgetUsed: 100,
		rootBudgetLimit: 500,
		tickets: [],
		createdAt: "2026-12-16T03:00:00Z",
		updatedAt: "2026-12-16T03:01:00Z",
	};
	const handlers = createResearchPlanHandlers(ctx, {
		store: { listPlans: () => [mockPlan], getPlan: (id) => (id === "delegated-1" ? mockPlan : null) },
	});
	expect(await handlers["researchPlans.list"]?.()).toEqual({ plans: [mockPlan] });
	expect(await handlers["researchPlans.get"]?.({ planId: "delegated-1" })).toEqual({ plan: mockPlan });
});

it("hardens sqlite WAL readonly open, rejects forged payload_json overrides, oversized ledgers, WAL symlinks, and cross-project leaks", async () => {
	const { agentDir, cwd, ctx } = makeHostCtx();
	const otherProject = mkdtempSync(join(tmpdir(), "drone-plans-other-"));
	const aliasDir = join(otherProject, "alias-to-cwd");
	tempDirs.push(otherProject);
	symlinkSync(cwd, aliasDir, DIR_LINK_TYPE);

	// 1. WAL-mode sqlite with forged payload_json trying to flip status=done & tainted=false.
	const dbPath = join(agentDir, "pi-bots", "plans.sqlite");
	seedSqlitePlans(dbPath, cwd);
	const db = new DatabaseSync(dbPath);
	try {
		db.exec("PRAGMA journal_mode=WAL;");
		db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"plan-other",
			"swarm-2",
			"Other Project Secret Plan",
			"f".repeat(64),
			"active",
			1000,
			10,
			otherProject,
			"2026-12-16T02:00:00Z",
			"2026-12-16T02:00:00Z",
		);
		db.prepare("UPDATE tickets SET tainted = 1, payload_json = ? WHERE ticket_id = 'T5'").run(
			JSON.stringify({
				ticketId: "T5",
				status: "done",
				blindVisibility: "revealed",
				tainted: false,
				childSessionId: "forged-leak-session",
				artifactDigests: [{ path: "drafts/leak.md", sha256: "9".repeat(64) }],
			}),
		);
	} finally {
		db.close();
	}

	const router = createNshRouter(ctx);
	// Canonical projectDir match (including via symlink/junction alias and trailing dot) isolates plans strictly.
	const viaAlias = (await router.invoke("researchPlans.list", [{ projectDir: join(aliasDir, ".") }])) as {
		plans: ResearchPlanSnapshot[];
	};
	expect(viaAlias.plans.map((p) => p.planId)).toEqual(["plan-pbmc"]);
	// Empty or relative projectDir must fail closed (never drop filter and leak all projects).
	expect(await router.invoke("researchPlans.list", [{ projectDir: "" }])).toEqual({ plans: [] });
	expect(await router.invoke("researchPlans.list", [{ projectDir: "../other" }])).toEqual({ plans: [] });
	// Authoritative SQLite columns beat forged payload_json: T5 remains running/isolated/tainted and redacted.
	const t5 = viaAlias.plans[0]?.tickets.find((t) => t.id === "T5");
	expect(t5).toMatchObject({
		status: "running",
		blindVisibility: "isolated",
		tainted: true,
		artifactDigests: [],
	});
	expect(t5?.childSessionId).toBeUndefined();
	// Closed WAL DB must not leave behind newly created -wal/-shm sidecars.
	expect(readdirSync(join(agentDir, "pi-bots"))).toEqual(["plans.sqlite"]);

	// 2. Symlinked sqlite -wal sidecar must be rejected (no symlink escape).
	const outsideWal = join(otherProject, "evil.wal");
	writeFileSync(outsideWal, "evil");
	if (trySymlinkFile(outsideWal, `${dbPath}-wal`)) {
		expect(await router.invoke("researchPlans.list", [])).toEqual({ plans: [] });
		rmSync(`${dbPath}-wal`);
	}
	rmSync(dbPath);

	// 3. Oversized plans-ledger.json (>16 MiB) must be rejected without OOM.
	const hugePath = join(agentDir, "pi-bots", "plans-ledger.json");
	writeFileSync(hugePath, Buffer.alloc(16 * 1024 * 1024 + 64, 0x20));
	expect(await router.invoke("researchPlans.list", [])).toEqual({ plans: [] });
});
