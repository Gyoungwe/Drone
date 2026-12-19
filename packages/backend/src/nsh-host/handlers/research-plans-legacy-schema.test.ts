import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, ResearchPlanSnapshot } from "../types";

const cleanupDirs: string[] = [];

afterEach(() => {
	for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// pi-bots < 0.4.3 created `plans` without `project_dir`; 0.4.3 adds it via ALTER TABLE on open.
function seedPlans(dbPath: string, withProjectDir: boolean, projectDir: string): void {
	const db = new DatabaseSync(dbPath);
	try {
		const projectCol = withProjectDir ? "project_dir TEXT," : "";
		db.exec(`
			CREATE TABLE plans (
				plan_id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, title TEXT NOT NULL, plan_hash TEXT NOT NULL,
				status TEXT NOT NULL, root_budget_limit REAL NOT NULL, root_budget_used REAL NOT NULL,
				${projectCol} created_at TEXT NOT NULL, updated_at TEXT NOT NULL
			);
			CREATE TABLE tickets (
				plan_id TEXT NOT NULL, ticket_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
				rework_round INTEGER NOT NULL, max_rework_rounds INTEGER NOT NULL, blind_visibility TEXT NOT NULL,
				tainted INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
				PRIMARY KEY (plan_id, ticket_id)
			);
		`);
		const ts = "2026-12-20T00:00:00Z";
		const base = ["swarm-1", "Plan", "a".repeat(64), "active", 0, 0];
		const insert = withProjectDir
			? db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
			: db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
		for (const planId of ["plan-a", "plan-b"]) {
			const row = withProjectDir ? [planId, ...base, projectDir, ts, ts] : [planId, ...base, ts, ts];
			insert.run(...row);
		}
	} finally {
		db.close();
	}
}

async function listPlans(withProjectDir: boolean, filterByProject: boolean): Promise<string[]> {
	const root = mkdtempSync(join(tmpdir(), "drone-plans-schema-"));
	cleanupDirs.push(root);
	const [agentDir, project] = [join(root, "agent"), join(root, "project")];
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	mkdirSync(join(project, ".drone-runs", "plan-a"), { recursive: true });
	seedPlans(join(agentDir, "pi-bots", "plans.sqlite"), withProjectDir, project);
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: project,
		workspaceRoots: new Set([project]),
		emitEvent: () => undefined,
	};
	const args = filterByProject ? [{ projectDir: project }] : [{}];
	const { plans } = (await createNshRouter(ctx).invoke("researchPlans.list", args)) as {
		plans: ResearchPlanSnapshot[];
	};
	return plans.map((plan) => plan.planId);
}

it("reads pi-bots 0.4.3 plans.sqlite with project_dir and scopes by it", async () => {
	expect(await listPlans(true, true)).toEqual(["plan-a", "plan-b"]);
});

it("reads legacy plans.sqlite without project_dir, scoping via .drone-runs/<planId>", async () => {
	expect(await listPlans(false, false)).toEqual(["plan-a", "plan-b"]);
	expect(await listPlans(false, true)).toEqual(["plan-a"]);
});
