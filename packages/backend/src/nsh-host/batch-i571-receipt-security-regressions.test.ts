import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import type { BotHostRuntime } from "../bots/host-runtime";
import { PI_BOTS_EVENTS } from "../extensions/pi-bots-events";
import type { PiBotsHandoffRecord, PiBotsRunRecord, PiBotsStoreLibrary } from "../extensions/pi-bots-store";
import { attachPiBotsRunLifecycle } from "../extensions/pi-bots-wakeup";
import { readSessionMessagesFromContent } from "../session/messages";
import { SessionRegistry } from "../session/registry";
import { mapSessionMessages } from "./conversation-trace";
import { reconcilePersistedHandoffs } from "./handoff-reconcile";
import { projectReceiptRow, sanitizeReceiptText, validateReceiptArtifact } from "./receipt-projection";
import { preloadReceiptScope } from "./receipt-replay";
import { resolveReceiptContext } from "./receipt-store";

const noop = () => undefined;
const tempDirs: string[] = [];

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

function seedBlindPlan(agentDir: string, projectDir: string) {
	mkdirSync(join(agentDir, "pi-bots"), { recursive: true });
	const db = new DatabaseSync(join(agentDir, "pi-bots", "plans.sqlite"));
	const ts = "2026-12-23T00:00:00Z";
	db.exec(`
		CREATE TABLE plans (plan_id TEXT PRIMARY KEY, project_dir TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
		CREATE TABLE tickets (ticket_id TEXT PRIMARY KEY, plan_id TEXT, kind TEXT, status TEXT, assignee_bot_id TEXT, child_session_id TEXT, blind_visibility TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
		CREATE TABLE swarm_members (member_id TEXT PRIMARY KEY, plan_id TEXT, display_name TEXT, role_summary TEXT, brief TEXT, status TEXT, current_ticket_id TEXT, child_session_id TEXT, ephemeral INTEGER, spawned_at TEXT, updated_at TEXT, payload_json TEXT);
	`);
	db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		"plan-1",
		projectDir,
		"Blind Study",
		"active",
		ts,
		ts,
		"{}",
	);
	db.prepare("INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
		"t-blind",
		"plan-1",
		"blind_review",
		"running",
		"reviewer-slot-1",
		"child-blind",
		"isolated",
		ts,
		ts,
		"{}",
	);
	db.prepare("INSERT INTO swarm_members VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
		"reviewer-slot-1",
		"plan-1",
		"匿名盲审",
		"blind",
		"audit",
		"working",
		"t-blind",
		"child-blind",
		1,
		ts,
		ts,
		JSON.stringify({ presetBotId: "review" }),
	);
	db.close();
}

function makeBlindRun(projectDir: string, extra: Partial<PiBotsRunRecord> = {}): PiBotsRunRecord {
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

it("blocks blind-review isolation without anchor leak, even when parent is closed or planId is omitted", async () => {
	const agentDir = makeDir("drone-rev-blind-agent-");
	const projectDir = makeDir("drone-rev-blind-proj-");
	seedBlindPlan(agentDir, projectDir);
	const appended: unknown[] = [];
	const parentReg = {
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
	};
	const runNoPlanId = makeBlindRun(projectDir);
	expect(await resolveReceiptContext(parentReg, runNoPlanId, agentDir)).toBeNull();
	expect(appended).toHaveLength(0);
	expect(await resolveReceiptContext(undefined, runNoPlanId, agentDir)).toBeNull();

	mkdirSync(join(agentDir, "pi-bots", "handoffs"), { recursive: true });
	writeFileSync(
		join(agentDir, "pi-bots", "runs.json"),
		JSON.stringify({ v: 1, runs: { "run-blind": { ...runNoPlanId, handoffId: "ho-blind" } } }),
	);
	writeFileSync(
		join(agentDir, "pi-bots", "handoffs", "ho-blind.json"),
		JSON.stringify({
			...makeIsolatedHandoff(runNoPlanId, "ho-blind", "SECRET BLIND REVIEW"),
			isolated: undefined,
		}),
	);
	const jsonl = [
		JSON.stringify({ type: "session", id: "parent-1", cwd: projectDir, timestamp: "2026-12-23T01:00:00Z" }),
		JSON.stringify({
			id: "cm-1",
			parentId: null,
			type: "custom_message",
			customType: "pi-bots.dispatch-result",
			content: "done",
			display: true,
			details: { v: 1, runId: "run-blind", sessionId: "child-blind", to: "review", state: "finished" },
			timestamp: "2026-12-23T01:05:00Z",
		}),
	].join("\n");
	const raw = readSessionMessagesFromContent(jsonl);
	const scope = await preloadReceiptScope(agentDir, raw, { sessionId: "parent-1", cwd: projectDir });
	expect(JSON.stringify(mapSessionMessages(raw, agentDir, scope))).not.toContain("SECRET BLIND REVIEW");
});

it("drops isolated handoffs in pi-bots-wakeup and handoff-reconcile", async () => {
	const agentDir = makeDir("drone-rev-iso-ho-agent-");
	const projectDir = makeDir("drone-rev-iso-ho-proj-");
	mkdirSync(join(agentDir, "pi-bots", "handoffs"), { recursive: true });
	const run = makeBlindRun(projectDir, { runId: "run-iso-ho", sessionId: "c-iso", handoffId: "ho-iso" });
	const handoff = makeIsolatedHandoff(run, "ho-iso", "DO NOT LEAK HANDOFF");
	writeFileSync(
		join(agentDir, "pi-bots", "runs.json"),
		JSON.stringify({ v: 1, runs: { "run-iso-ho": run } }),
	);
	writeFileSync(join(agentDir, "pi-bots", "handoffs", "ho-iso.json"), JSON.stringify(handoff));

	const bus = createBus();
	const emitted: SessionEvent[] = [];
	const woke: string[] = [];
	const bots = {
		agentDir: () => agentDir,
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
		registry: new SessionRegistry(),
		boundSessionId: () => "parent-1",
		emitSessionEvent: (_sid, ev) => emitted.push(ev),
		wakeParentSession: async (_sid, _k, s) => {
			woke.push(s);
			return true;
		},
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
	expect(emitted).toHaveLength(0);
	expect(woke).toHaveLength(0);

	const rows = [
		{
			id: "r1",
			role: "assistant" as const,
			content: "",
			createdAt: 1,
			subagentHandoff: {
				runId: "run-iso-ho",
				childSessionId: "c-iso",
				botId: "review",
				title: "审稿",
				status: "running" as const,
				summary: "",
				stepCount: 0,
				childMessages: [],
			},
		},
	];
	reconcilePersistedHandoffs(rows, agentDir, { sessionId: "parent-1", cwd: projectDir });
	expect(rows[0]?.subagentHandoff?.summary).not.toContain("DO NOT LEAK HANDOFF");
});

it("redacts secrets across truncation boundaries, strips BiDi/ALM from fallback botDisplayName, and rejects newline paths", () => {
	const proj = makeDir("drone-rev-san-proj-");
	const sanitized = sanitizeReceiptText(`${"a".repeat(25)} sk-1234567890abcdefghijklmnop`, 35);
	expect(sanitized).toBeDefined();
	expect(sanitized).not.toContain("sk-1234");
	expect(sanitized).toContain("[redacted");

	const row = projectReceiptRow(
		{
			v: 1,
			parentSessionId: "p-1",
			cwd: proj,
			runId: "run-bidi",
			handoffId: "ho-bidi",
			childSessionId: "c-1",
			botId: "evil\u202e\u061cbot",
			revision: 1,
			createdAt: 1000,
			outcome: "succeeded",
			summary: "ok\u061c",
		},
		"p-1",
		proj,
	);
	expect(row?.subagentHandoff?.receipt?.botDisplayName).toBe("evilbot");
	expect(row?.subagentHandoff?.receipt?.summary).toBe("ok");

	// Windows NTFS forbids control chars like \n/\t in filenames; still verify validator rejection on all OSes.
	if (process.platform !== "win32") writeFileSync(join(proj, "bad\nname.txt"), "hi", "utf8");
	expect(validateReceiptArtifact({ path: "bad\nname.txt" }, proj)).toEqual([]);
	expect(validateReceiptArtifact({ path: "bad\tname.txt" }, proj)).toEqual([]);
	expect(validateReceiptArtifact({ path: "..\\secret.txt" }, proj)).toEqual([]);
	expect(validateReceiptArtifact({ path: "C:/secret.txt" }, proj)).toEqual([]);

	const zeroWidthSecret = sanitizeReceiptText(`a${"\u200B".repeat(4120)} sk-1234567890abcdefghijklmnop`, 35);
	expect(zeroWidthSecret).toBe("a [redacted]");

	const collapsedSecrets = sanitizeReceiptText(
		`sk-${"a".repeat(2000)} sk-${"b".repeat(2000)} sk-1234567890abcdefghijklmnop`,
		40,
	);
	expect(collapsedSecrets).toBe("[redacted] [redacted] [redacted]");
});
