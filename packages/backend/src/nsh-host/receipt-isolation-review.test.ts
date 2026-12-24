import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import type { PiBotsRunRecord } from "../extensions/pi-bots-store";
import { checkLedgerIsolationSync, hasPlanStoreFiles, loadPlanIsolationIndex } from "./receipt-isolation";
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
