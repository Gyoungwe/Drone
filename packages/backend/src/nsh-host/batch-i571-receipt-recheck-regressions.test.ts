import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent, SessionMessage } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import type { BotHostRuntime } from "../bots/host-runtime";
import { PI_BOTS_EVENTS } from "../extensions/pi-bots-events";
import type { PiBotsHandoffRecord, PiBotsRunRecord, PiBotsStoreLibrary } from "../extensions/pi-bots-store";
import { attachPiBotsRunLifecycle } from "../extensions/pi-bots-wakeup";
import { SessionRegistry } from "../session/registry";
import { mapSessionMessages } from "./conversation-trace";
import { reconcilePersistedHandoffs } from "./handoff-reconcile";
import { checkLedgerIsolationSync, hasPlanStoreFiles } from "./receipt-isolation";
import { preloadReceiptScope } from "./receipt-replay";
import { resolveReceiptContext } from "./receipt-store";

const noop = () => undefined;
const tempDirs: string[] = [];
const PLAN_TS = "2026-12-23T00:00:00Z";
const SCHEMA_SQL = `
	CREATE TABLE plans (plan_id TEXT PRIMARY KEY, project_dir TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
	CREATE TABLE tickets (ticket_id TEXT PRIMARY KEY, plan_id TEXT, kind TEXT, status TEXT, assignee_bot_id TEXT, child_session_id TEXT, blind_visibility TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
	CREATE TABLE swarm_members (member_id TEXT PRIMARY KEY, plan_id TEXT, display_name TEXT, role_summary TEXT, brief TEXT, status TEXT, current_ticket_id TEXT, child_session_id TEXT, ephemeral INTEGER, spawned_at TEXT, updated_at TEXT, payload_json TEXT);
`;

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

function seedDb(
	agentDir: string,
	projectDir: string,
	ticket: { assignee: string; childSessionId: string | null },
	members: Array<{
		id: string;
		name: string;
		role: string;
		status: string;
		ticketId: string | null;
		childSessionId: string;
	}>,
) {
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	const db = new DatabaseSync(join(agentDir, "pi-bots", "plans.sqlite"));
	db.exec(SCHEMA_SQL);
	db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		"plan-1",
		projectDir,
		"Blind",
		"active",
		PLAN_TS,
		PLAN_TS,
		"{}",
	);
	db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
		"t-blind",
		"plan-1",
		"blind_review",
		"running",
		ticket.assignee,
		ticket.childSessionId,
		"isolated",
		PLAN_TS,
		PLAN_TS,
		"{}",
	);
	const insertMember = db.prepare("INSERT INTO swarm_members VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
	for (const m of members) {
		insertMember.run(
			m.id,
			"plan-1",
			m.name,
			m.role,
			"audit",
			m.status,
			m.ticketId,
			m.childSessionId,
			1,
			PLAN_TS,
			PLAN_TS,
			JSON.stringify({ presetBotId: "review" }),
		);
	}
	db.close();
}

function makeRun(projectDir: string, extra: Partial<PiBotsRunRecord> = {}): PiBotsRunRecord {
	return {
		v: 1,
		runId: "run-blind",
		rootRunId: "run-blind",
		dispatchId: "disp-blind",
		sessionId: "child-blind",
		parentSessionId: "parent-1",
		state: "finished",
		status: "completed",
		outcome: "succeeded",
		revision: 1,
		from: "main",
		to: "review",
		depth: 1,
		round: 1,
		cwd: projectDir,
		task: "blind review",
		tokenUsage: 10,
		startedAt: "2026-12-23T01:00:00Z",
		finishedAt: "2026-12-23T01:05:00Z",
		...extra,
	};
}

function makeIsolatedHandoff(run: PiBotsRunRecord, id: string, summary: string): PiBotsHandoffRecord {
	return {
		v: 2,
		id,
		runId: run.runId,
		rootRunId: run.runId,
		dispatchId: run.dispatchId,
		sessionId: run.sessionId,
		botId: run.to,
		isReview: true,
		bundledReview: false,
		verdict: "issue",
		outcome: "succeeded",
		reportSource: "child",
		summary,
		isolated: true,
		evidence: [],
		findings: [],
		droppedWithoutEvidence: 0,
		candidates: [],
		reviewedFiles: [],
		signed: false,
		createdAt: "2026-12-23T01:05:00Z",
	} as unknown as PiBotsHandoffRecord;
}

function createBus() {
	const listeners = new Map<string, Set<(p: unknown) => void>>();
	return {
		on: (t: string, fn: (p: unknown) => void) => {
			const set = listeners.get(t) ?? new Set();
			set.add(fn);
			listeners.set(t, set);
			return () => set.delete(fn);
		},
		emit: (t: string, p: unknown) => {
			for (const fn of listeners.get(t) ?? []) fn(p);
		},
	};
}

it("blocks reconcilePersistedHandoffs plan-level blind leak", async () => {
	const agentDir = makeDir("drone-rev-ce1a-agent-");
	const projectDir = makeDir("drone-rev-ce1a-proj-");
	seedDb(agentDir, projectDir, { assignee: "reviewer-slot-1", childSessionId: "child-blind" }, [
		{
			id: "reviewer-slot-1",
			name: "匿名盲审",
			role: "blind",
			status: "working",
			ticketId: "t-blind",
			childSessionId: "child-blind",
		},
	]);
	mkdirSync(join(agentDir, "pi-bots", "handoffs"), { recursive: true });
	const blindRun = makeRun(projectDir, {
		handoffId: "ho-blind",
		summary: "SECRET RUN SUMMARY",
		verdict: "issue",
	} as Partial<PiBotsRunRecord>);
	writeFileSync(
		join(agentDir, "pi-bots", "runs.json"),
		JSON.stringify({ v: 1, runs: { "run-blind": blindRun } }),
	);
	writeFileSync(
		join(agentDir, "pi-bots", "handoffs", "ho-blind.json"),
		JSON.stringify({
			...makeIsolatedHandoff(blindRun, "ho-blind", "SECRET BLIND HANDOFF SUMMARY"),
			isolated: undefined,
		}),
	);
	const raw: SessionMessage[] = [
		{
			role: "subagent",
			timestamp: 1000,
			runs: [
				{
					agent: "review",
					runId: "run-blind",
					childSessionId: "child-blind",
					status: "running",
					summary: "",
				},
			],
		},
	];
	const scope = await preloadReceiptScope(agentDir, raw, { sessionId: "parent-1", cwd: projectDir });
	const projected = JSON.stringify(mapSessionMessages(raw, agentDir, scope));
	expect(projected).not.toContain("SECRET BLIND HANDOFF SUMMARY");
	expect(projected).not.toContain("SECRET RUN SUMMARY");
	expect(projected).not.toContain('"verdict":"issue"');
});

it("refuses run summary/verdict fallback when only handoff is marked isolated", () => {
	const projectDir = makeDir("drone-rev-ce1a-ho-proj-");
	const isoOnlyDir = makeDir("drone-rev-ce1a-ho-");
	mkdirSync(join(isoOnlyDir, "pi-bots", "handoffs"), { recursive: true });
	const plainRun = makeRun(projectDir, {
		runId: "run-ho-only",
		sessionId: "c-ho-only",
		handoffId: "ho-only",
		summary: "DO NOT FALLBACK RUN SUMMARY",
		verdict: "issue",
	} as Partial<PiBotsRunRecord>);
	writeFileSync(
		join(isoOnlyDir, "pi-bots", "runs.json"),
		JSON.stringify({ v: 1, runs: { "run-ho-only": plainRun } }),
	);
	writeFileSync(
		join(isoOnlyDir, "pi-bots", "handoffs", "ho-only.json"),
		JSON.stringify(makeIsolatedHandoff(plainRun, "ho-only", "SECRET HANDOFF")),
	);
	const rows = [
		{
			id: "r-ho-only",
			role: "assistant" as const,
			content: "",
			createdAt: 1,
			subagentHandoff: {
				runId: "run-ho-only",
				childSessionId: "c-ho-only",
				botId: "review",
				title: "审稿",
				status: "running" as const,
				summary: "",
				stepCount: 0,
				childMessages: [],
			},
		},
	];
	reconcilePersistedHandoffs(rows, isoOnlyDir, { sessionId: "parent-1", cwd: projectDir });
	expect(rows[0]?.subagentHandoff).toMatchObject({ status: "running", summary: "" });
	expect(rows[0]?.subagentHandoff).not.toHaveProperty("verdict");
});

it("blocks assignee_bot_id isolation bypass across sqlite and ledger even with shadowing public member", async () => {
	const agentDir = makeDir("drone-rev-ce1b-agent-");
	const projectDir = makeDir("drone-rev-ce1b-proj-");
	seedDb(agentDir, projectDir, { assignee: "reviewer-slot-1", childSessionId: null }, [
		{
			id: "reviewer-public",
			name: "公开审稿",
			role: "open",
			status: "idle",
			ticketId: null,
			childSessionId: "child-public",
		},
		{
			id: "reviewer-slot-1",
			name: "匿名盲审",
			role: "blind",
			status: "idle",
			ticketId: null,
			childSessionId: "child-blind",
		},
	]);
	expect(
		await resolveReceiptContext(
			undefined,
			makeRun(projectDir, { planId: "plan-1" } as Partial<PiBotsRunRecord>),
			agentDir,
		),
	).toBeNull();
	expect(await resolveReceiptContext(undefined, makeRun(projectDir), agentDir)).toBeNull();
	expect(
		await resolveReceiptContext(
			undefined,
			makeRun(projectDir, { sessionId: "child-unseen", planId: "plan-1" } as Partial<PiBotsRunRecord>),
			agentDir,
		),
	).toBeNull();

	const ledgerDir = makeDir("drone-rev-ce1b-ledger-");
	mkdirSync(join(ledgerDir, "pi-bots"), { recursive: true });
	writeFileSync(
		join(ledgerDir, "pi-bots", "plans-ledger.json"),
		JSON.stringify({
			plans: { "plan-1": { planId: "plan-1", projectDir } },
			tickets: [
				{
					ticketId: "t-blind",
					planId: "plan-1",
					status: "running",
					blindVisibility: "isolated",
					assigneeBotId: "reviewer-slot-1",
				},
			],
			members: [
				{
					memberId: "reviewer-slot-1",
					planId: "plan-1",
					childSessionId: "child-blind",
					presetBotId: "review",
				},
			],
		}),
	);
	expect(
		checkLedgerIsolationSync(ledgerDir, undefined, {
			cwd: projectDir,
			to: "review",
			sessionId: "child-blind",
		}),
	).toBe(false);
});

it("avoids open-parent anchor leak on isolated handoff and fails closed on dangling symlink plan store", async () => {
	const projectDir = makeDir("drone-rev-ce1c-proj-");
	const openDir = makeDir("drone-rev-ce1c-agent-");
	const run = makeRun(projectDir, { runId: "run-iso-ho", sessionId: "c-iso", handoffId: "ho-iso" });
	const handoff = makeIsolatedHandoff(run, "ho-iso", "SECRET");
	const appended: unknown[] = [];
	const registry = new SessionRegistry();
	registry.add({
		session: {
			sessionId: "parent-1",
			sessionManager: {
				getEntries: () => [],
				getBranch: () => [],
				appendCustomEntry: (customType: string, data: unknown) => {
					appended.push({ customType, data });
					return "anchor-leaked";
				},
			},
		} as never,
		cwd: projectDir,
		unsubscribe: noop,
	});
	const bus = createBus();
	const emitted: SessionEvent[] = [];
	const bots = {
		agentDir: () => openDir,
		store: async () =>
			({
				readRunRecord: () => run,
				readHandoff: () => handoff,
				readBotRoster: () => [],
			}) as unknown as PiBotsStoreLibrary,
		signing: { ready: async () => false, verifyPayload: () => false },
	} as unknown as BotHostRuntime;
	const detach = attachPiBotsRunLifecycle(bus as never, {
		bots,
		registry,
		boundSessionId: () => "parent-1",
		emitSessionEvent: (_sid, ev) => emitted.push(ev),
		wakeParentSession: async () => true,
	});
	bus.emit(PI_BOTS_EVENTS.runSettled, {
		v: 1,
		runId: run.runId,
		dispatchId: run.dispatchId,
		sessionId: run.sessionId,
		state: "finished",
		outcome: "succeeded",
		revision: 1,
		handoffId: "ho-iso",
	});
	await new Promise((r) => setTimeout(r, 25));
	detach();
	expect(appended).toHaveLength(0);
	expect(emitted).toHaveLength(0);

	const symDir = makeDir("drone-rev-sym-agent-");
	mkdirSync(join(symDir, "pi-bots"), { recursive: true });
	try {
		symlinkSync(join(symDir, "missing-target.sqlite"), join(symDir, "pi-bots", "plans.sqlite"));
		expect(hasPlanStoreFiles(symDir)).toBe(true);
		expect(await resolveReceiptContext(undefined, makeRun(projectDir), symDir)).toBeNull();
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (process.platform !== "win32" || (code !== "EPERM" && code !== "ENOTSUP" && code !== "EACCES"))
			throw err;
	}
	const juncDir = makeDir("drone-rev-junc-agent-");
	symlinkSync(makeDir("drone-rev-junc-target-"), join(juncDir, "pi-bots"), "junction");
	expect(hasPlanStoreFiles(juncDir)).toBe(true);
	expect(await resolveReceiptContext(undefined, makeRun(projectDir), juncDir)).toBeNull();
});
