import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import type { PiBotsRunRecord } from "../extensions/pi-bots-store";
import { loadAllPlans } from "./handlers/research-plans";
import {
	checkLedgerIsolationSync,
	checkRunPlanIsolationSync,
	hasPlanStoreFiles,
	loadPlanIsolationIndex,
} from "./receipt-isolation";
import { resolveReceiptContext } from "./receipt-store";

const tempDirs: string[] = [];
const DIR_LINK = process.platform === "win32" ? "junction" : "dir";
const TS = "2026-12-25T00:00:00Z";

function makeDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function seedClaimedBlindSqlite(agentDir: string, projectDir: string, claimedBy: string) {
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	const db = new DatabaseSync(join(agentDir, "pi-bots", "plans.sqlite"));
	try {
		db.exec(`
			CREATE TABLE plans (plan_id TEXT PRIMARY KEY, project_dir TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
			CREATE TABLE tickets (ticket_id TEXT PRIMARY KEY, plan_id TEXT, kind TEXT, status TEXT, assignee_bot_id TEXT, child_session_id TEXT, blind_visibility TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
		`);
		db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?)").run(
			"plan-claimed",
			projectDir,
			"Claimed Blind",
			"active",
			TS,
			TS,
			"{}",
		);
		db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"t-blind",
			"plan-claimed",
			"blind_review",
			"running",
			null,
			null,
			"isolated",
			TS,
			TS,
			JSON.stringify({ claimedBy }),
		);
	} finally {
		db.close();
	}
}

function makeRun(projectDir: string, to: string, sessionId: string): PiBotsRunRecord {
	return {
		v: 1,
		runId: `run-${sessionId}`,
		rootRunId: `run-${sessionId}`,
		sessionId,
		parentSessionId: "parent-1",
		state: "finished",
		status: "completed",
		outcome: "succeeded",
		revision: 1,
		from: "main",
		to,
		depth: 1,
		round: 1,
		cwd: projectDir,
		task: "blind review",
		tokenUsage: 10,
		startedAt: TS,
		finishedAt: TS,
	};
}

it("fails closed on invalid/relative cwd when plan store files exist", async () => {
	const agentDir = makeDir("drone-iso-rel-agent-");
	const projectDir = makeDir("drone-iso-rel-proj-");
	seedClaimedBlindSqlite(agentDir, projectDir, "blind-reviewer");

	expect(
		checkLedgerIsolationSync(agentDir, undefined, {
			cwd: "",
			to: "blind-reviewer",
			sessionId: "child-1",
		}),
	).toBe(false);
	expect(
		checkLedgerIsolationSync(agentDir, undefined, {
			cwd: "relative/project",
			to: "blind-reviewer",
			sessionId: "child-1",
		}),
	).toBe(false);
	expect((await loadPlanIsolationIndex(agentDir, "")).ok).toBe(false);
	expect((await loadPlanIsolationIndex(agentDir, "relative/project")).ok).toBe(false);
});

it("blocks blind-review receipt leak via claimedBy and compound assignee keys without planId", async () => {
	const agentDir = makeDir("drone-iso-claimed-agent-");
	const projectDir = makeDir("drone-iso-claimed-proj-");
	seedClaimedBlindSqlite(agentDir, projectDir, "blind-reviewer");

	expect(
		await resolveReceiptContext(undefined, makeRun(projectDir, "blind-reviewer", "unseen-child"), agentDir),
	).toBeNull();
	expect(
		await resolveReceiptContext(undefined, makeRun(projectDir, "other-bot", "other-child"), agentDir),
	).toEqual({});

	const ledgerAgent = makeDir("drone-iso-compound-agent-");
	mkdirSync(join(ledgerAgent, "pi-bots"), { recursive: true });
	writeFileSync(
		join(ledgerAgent, "pi-bots", "plans-ledger.json"),
		JSON.stringify({
			plans: { "plan-c": { planId: "plan-c", projectDir, status: "active" } },
			tickets: [
				{
					ticketId: "t-blind",
					planId: "plan-c",
					kind: "blind_review",
					status: "running",
					blindVisibility: "isolated",
					claimedBy: "blind-reviewer:t-blind",
				},
			],
		}),
	);
	expect(
		checkLedgerIsolationSync(ledgerAgent, undefined, {
			cwd: projectDir,
			to: "blind-reviewer",
			sessionId: "unseen-child-2",
		}),
	).toBe(false);
	expect(
		await resolveReceiptContext(
			undefined,
			makeRun(projectDir, "blind-reviewer", "unseen-child-2"),
			ledgerAgent,
		),
	).toBeNull();
});

it("fails closed in zero-domain mode when agentDir is a symlink or pi-bots is a regular file", async () => {
	const root = makeDir("drone-iso-zd-");
	const realAgent = join(root, "real-agent");
	const linkAgent = join(root, "link-agent");
	mkdirSync(realAgent, { recursive: true });
	symlinkSync(realAgent, linkAgent, DIR_LINK);

	expect(hasPlanStoreFiles(linkAgent, [])).toBe(true);
	expect((await loadPlanIsolationIndex(linkAgent, root, [])).ok).toBe(false);
	expect(
		checkLedgerIsolationSync(linkAgent, undefined, { cwd: root, to: "review", sessionId: "child-zd" }, []),
	).toBe(false);

	const fileAgent = join(root, "file-agent");
	mkdirSync(fileAgent, { recursive: true });
	writeFileSync(join(fileAgent, "pi-bots"), "not-a-directory");
	expect(hasPlanStoreFiles(fileAgent, [])).toBe(true);
	expect((await loadPlanIsolationIndex(fileAgent, root, [])).ok).toBe(false);
});

it("fails closed on control-char cwd and dangling symlink cwd when plan store exists (Carbon R1 F1)", async () => {
	const agentDir = makeDir("drone-iso-f1-agent-");
	const projectDir = makeDir("drone-iso-f1-proj-");
	seedClaimedBlindSqlite(agentDir, projectDir, "blind-bot");

	for (const badCwd of [`${projectDir}\x07`, `${projectDir}\x1b[31m`, `${projectDir}\n`]) {
		expect((await loadPlanIsolationIndex(agentDir, badCwd)).ok).toBe(false);
		expect(
			checkLedgerIsolationSync(agentDir, undefined, { cwd: badCwd, to: "blind-bot", sessionId: "s1" }),
		).toBe(false);
		expect(await resolveReceiptContext(undefined, makeRun(badCwd, "blind-bot", "s1"), agentDir)).toBeNull();
	}

	const linkParent = makeDir("drone-iso-f1-link-");
	const brokenLink = join(linkParent, "dangling-proj");
	symlinkSync(join(linkParent, "nonexistent-target"), brokenLink, DIR_LINK);
	expect((await loadPlanIsolationIndex(agentDir, brokenLink)).ok).toBe(false);
	expect(
		checkLedgerIsolationSync(agentDir, undefined, { cwd: brokenLink, to: "blind-bot", sessionId: "s1" }),
	).toBe(false);
});

it("blocks coexisting assigneeBotId+claimedBy bypass and compound-key member childSessionId leak (Carbon R1 F2)", async () => {
	const agentDir = makeDir("drone-iso-f2-agent-");
	const projectDir = makeDir("drone-iso-f2-proj-");
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	writeFileSync(
		join(agentDir, "pi-bots", "plans-ledger.json"),
		JSON.stringify({
			plans: { "plan-f2": { planId: "plan-f2", projectDir, status: "active" } },
			tickets: [
				{
					ticketId: "t-blind",
					planId: "plan-f2",
					kind: "blind_review",
					status: "running",
					blindVisibility: "isolated",
					assigneeBotId: "old-slot",
					claimedBy: "reviewer-slot-1:t-blind",
				},
			],
			members: [
				{
					memberId: "reviewer-slot-1",
					planId: "plan-f2",
					presetBotId: "review",
					status: "working",
					currentTicketId: "t-done",
					childSessionId: "SECRET_BLIND_SESS",
				},
			],
		}),
	);

	expect(
		checkLedgerIsolationSync(agentDir, undefined, { cwd: projectDir, to: "review", sessionId: "s-unseen" }),
	).toBe(false);
	expect(
		await resolveReceiptContext(undefined, makeRun(projectDir, "review", "s-unseen"), agentDir),
	).toBeNull();

	const [plan] = await loadAllPlans(agentDir);
	expect(plan?.members?.[0]?.childSessionId).toBeUndefined();
	expect(JSON.stringify(plan)).not.toContain("SECRET_BLIND_SESS");
});

it("enforces blind isolation on legacy .drone-runs/<planId> plans without projectDir under scope (Carbon R1 F3)", async () => {
	const agentDir = makeDir("drone-iso-f3-agent-");
	const projectDir = makeDir("drone-iso-f3-proj-");
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	mkdirSync(join(projectDir, ".drone-runs", "plan-leg"), { recursive: true });
	writeFileSync(
		join(agentDir, "pi-bots", "plans-ledger.json"),
		JSON.stringify({
			plans: { "plan-leg": { planId: "plan-leg", status: "active" } },
			tickets: [
				{
					ticketId: "t-blind",
					planId: "plan-leg",
					kind: "blind_review",
					status: "running",
					blindVisibility: "isolated",
					claimedBy: "blind-reviewer",
				},
			],
		}),
	);

	const idx = await loadPlanIsolationIndex(agentDir, projectDir);
	expect(idx.ok).toBe(true);
	const scope = {
		sessionId: "parent-1",
		cwd: projectDir,
		plansLoaded: true,
		plans: idx.plans,
		isolatedSessionIds: idx.isolatedSessionIds,
		isolatedAssigneeKeysByPlan: idx.isolatedAssigneeKeysByPlan,
	};
	expect(
		checkRunPlanIsolationSync(
			agentDir,
			undefined,
			{ cwd: projectDir, to: "blind-reviewer", sessionId: "s-blind" },
			scope,
		).allowed,
	).toBe(false);
	expect(
		checkRunPlanIsolationSync(
			agentDir,
			"plan-leg",
			{ cwd: projectDir, to: "public-bot", sessionId: "s-public" },
			scope,
		).allowed,
	).toBe(true);
});
