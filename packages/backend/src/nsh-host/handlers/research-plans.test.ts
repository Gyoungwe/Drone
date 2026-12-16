import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, ResearchPlanSnapshot } from "../types";
import { createResearchPlanHandlers } from "./research-plans";

const tempDirs: string[] = [];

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
		reworkRound: 0,
		maxReworkRounds: 2,
		blindVisibility: "isolated",
		tainted: false,
		taintSources: [],
		summary: "SECRET_BLIND_DRAFT_VERDICT",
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
	expect(t5?.blockerReason).toBeUndefined();
	expect(JSON.stringify(t5)).not.toContain("SECRET_BLIND_DRAFT_VERDICT");
	expect(JSON.stringify(t5)).not.toContain("SECRET_DRAFT_REASON");
	expect(statSync(dbPath).mtimeMs).toBe(mtimeBefore);
});

it("falls back to plans-ledger.json and stays backward-compatible when no ledger exists", async () => {
	const { agentDir, ctx } = makeHostCtx();
	const router = createNshRouter(ctx);
	expect(await router.invoke("researchPlans.list", [])).toEqual({ plans: [] });
	expect(await router.invoke("researchPlans.get", [{ planId: "missing" }])).toEqual({ plan: null });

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
	expect(res.plan).toMatchObject({ planId: "plan-json", storageBackend: "jsonl", status: "blocked" });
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
	symlinkSync(outsideLedger, join(agentDir, "pi-bots", "plans-ledger.json"));

	const router = createNshRouter(ctx);
	expect(await router.invoke("researchPlans.list", [])).toEqual({ plans: [] });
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
