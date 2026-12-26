import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { SessionControlService } from "../services/session-control";
import { SessionEventService } from "../services/session-events";
import { EventRateTracker } from "../session/rates";
import { SessionRegistry } from "../session/registry";
import { StreamGuard } from "../session/stream-guard";
import { SessionTraces } from "../session/traces";
import { bridgeBackendEvents } from "./events-bridge";
import { createSessionHandlers } from "./handlers/sessions";
import { projectReceiptRow, UNREPORTED_SUMMARY } from "./receipt-projection";
import { buildReceiptPayload } from "./receipt-store";
import { RunClock, runClock } from "./run-clock";
import { SubagentSnapshotTracker } from "./subagent-snapshot";
import type { DroneEvent, NshHostContext, SessionDetail, SessionSummary } from "./types";

const noop = () => undefined;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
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

function createClockServices() {
	const eventRates = new EventRateTracker();
	const events = new SessionEventService({
		runtime: {} as never,
		streamGuard: new StreamGuard(),
		eventRates,
		modelWait: { inspect: noop } as never,
		traces: new SessionTraces(),
		sessionTools: new Map(),
		hasSession: () => true,
		abort: async () => undefined,
		log: { info: noop, error: noop },
	});
	const registry = new SessionRegistry();
	registry.add({
		session: { sessionId: "sess-1", isStreaming: true, isCompacting: false } as never,
		cwd: "/tmp/proj",
		unsubscribe: noop,
	});
	const control = new SessionControlService({
		sessionEngine: {} as never,
		recovery: {} as never,
		modelWait: {} as never,
		eventRates,
		registry,
		getModelRuntime: async () => ({}) as never,
		requireSession: (id) => {
			const found = registry.get(id);
			if (!found) throw new Error(`Missing ${id}`);
			return found;
		},
		emitEvent: (sid, ev) => events.emit(sid, ev),
		log: { info: noop },
	});
	return { eventRates, events, control };
}

function createClockHandlers(control: SessionControlService) {
	return createSessionHandlers({
		defaultCwd: "/tmp/proj",
		agentDir: makeTempDir("drone-clock-agent-"),
		backend: {
			sessions: {
				listAllSessions: async () => [
					{
						sessionId: "sess-1",
						cwd: "/tmp/proj",
						createdAt: 100,
						modifiedAt: 200,
						messageCount: 1,
						active: true,
					},
					{
						sessionId: "sess-no-clock",
						cwd: "/tmp/proj",
						createdAt: 300,
						modifiedAt: 400,
						messageCount: 1,
						active: true,
					},
				],
				listActiveSessionRuntime: () => [
					...control.listActiveSessionRuntime(),
					{ sessionId: "sess-no-clock", streaming: true, compacting: false },
				],
				listArchivedSessionIds: async () => [],
				peekSessionMessages: async () => [],
				getSessionMessages: async () => [],
				listPendingAsks: () => [],
				getContextUsage: async () => null,
			},
		},
	} as unknown as NshHostContext);
}

it("preserves runStartedAt across tools/retries and ignores stale completions", () => {
	const clock = new RunClock();
	const start = clock.observe("s1", { type: "agent_start" }, 1_000);
	expect(start.stale).toBe(false);
	expect(start.clock?.runStartedAt).toBe(1_000);
	expect(clock.observe("s1", { type: "tool_execution_start" }, 2_000).clock).toEqual(start.clock);
	expect(clock.observe("s1", { type: "agent_end", willRetry: true }, 5_000).clock).toEqual(start.clock);
	expect(clock.observe("s1", { type: "agent_start" }, 60_000).clock).toEqual(start.clock);
	const ended = clock.observe("s1", { type: "agent_end" }, 70_000);
	expect(ended.clock).toEqual(start.clock);
	expect(clock.get("s1")).toBeUndefined();
	const next = clock.observe("s1", { type: "agent_start" }, 80_000);
	expect(next.clock?.activeRunId).not.toBe(start.clock?.activeRunId);
	expect(clock.observe("s1", { type: "agent_end", ...start.clock }, 90_000).stale).toBe(true);
	expect(clock.observe("s1", { type: "error", timestamp: 75_000 }, 90_001).stale).toBe(true);
	expect(clock.observe("s1", { type: "agent_settled" }, 90_002).stale).toBe(true);
	expect(clock.get("s1")).toEqual(next.clock);
	expect(clock.observe("s1", { type: "abort", ...next.clock }, 95_000).clock).toEqual(next.clock);
	expect(clock.get("s1")).toBeUndefined();
	const direct = clock.observe("s2", { type: "message_start", message: { role: "assistant" } }, 120_000);
	expect(direct.clock?.runStartedAt).toBe(120_000);
	clock.clear("s2");
	expect(clock.get("s2")).toBeUndefined();
});

it("propagates identical activeRunId/runStartedAt across events, runtime, sessions.list, and sessions.get", async () => {
	const { eventRates, events, control } = createClockServices();
	const handlers = createClockHandlers(control);
	const bridged: DroneEvent[] = [];
	const detach = bridgeBackendEvents(
		{ sessions: { onEvent: (fn) => events.onEvent(fn) } } as Partial<BackendServices>,
		(ev) => bridged.push(ev),
	);
	events.emit("sess-1", { type: "agent_start" } as SessionEvent);
	const runtime = control.listActiveSessionRuntime();
	const activeRunId = runtime[0]?.activeRunId;
	const runStartedAt = runtime[0]?.runStartedAt;
	expect(activeRunId).toBeTruthy();
	expect(runStartedAt).toBeGreaterThan(100);
	events.emit("sess-1", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "hi", contentIndex: 0 },
	} as unknown as SessionEvent);
	const list = (await handlers["sessions.list"]?.()) as SessionSummary[];
	const detail = (await handlers["sessions.get"]?.("sess-1")) as SessionDetail;
	expect(list.find((s) => s.id === "sess-1")).toMatchObject({ running: true, activeRunId, runStartedAt });
	expect(detail.meta).toMatchObject({ activeRunId, runStartedAt });
	const rowNoClock = list.find((s) => s.id === "sess-no-clock");
	expect(rowNoClock?.running).toBe(true);
	expect(rowNoClock?.runStartedAt).toBeUndefined();
	expect(rowNoClock?.activeRunId).toBeUndefined();
	events.emit("sess-1", { type: "agent_end", messages: [] } as unknown as SessionEvent);
	expect(runClock(eventRates).get("sess-1")).toBeUndefined();
	const deltas = bridged.filter(
		(e): e is Extract<DroneEvent, { type: "stream_delta" }> => e.type === "stream_delta",
	);
	expect(deltas).toHaveLength(2);
	expect(deltas[0]).toMatchObject({ activeRunId, runStartedAt });
	expect(deltas[1]).toMatchObject({ done: true, activeRunId, runStartedAt });
	detach();
});

it("keeps concurrent receipts independent, prevents revision downgrade, and marks unreported runs", () => {
	const projectDir = makeTempDir("drone-multi-proj-");
	const base = {
		v: 1,
		parentSessionId: "p-1",
		cwd: projectDir,
		parentMessageId: "a-1",
		botId: "analysis",
		revision: 2,
		outcome: "succeeded",
		summary: "完成",
	};
	const make = (over: Record<string, unknown>) => projectReceiptRow({ ...base, ...over }, "p-1", projectDir);
	const r1 = make({
		runId: "run-1",
		handoffId: "ho-1",
		childSessionId: "c-1",
		botDisplayName: "分析甲",
		createdAt: 2100,
	});
	const r2 = make({
		runId: "run-2",
		handoffId: "ho-2",
		childSessionId: "c-2",
		botDisplayName: "文献乙",
		createdAt: 2200,
	});
	const r3 = make({
		runId: "run-3",
		handoffId: "ho-3",
		childSessionId: "c-3",
		botDisplayName: "审稿丙",
		createdAt: 2300,
	});
	const r1b = make({
		runId: "run-1b",
		handoffId: "ho-1b",
		childSessionId: "c-1",
		botDisplayName: "分析甲",
		createdAt: 2400,
	});
	const unrep = make({
		runId: "run-u",
		handoffId: undefined,
		childSessionId: "c-4",
		outcome: "failed",
		isUnreported: true,
		createdAt: 2500,
	});
	expect(new Set([r1?.id, r2?.id, r3?.id, r1b?.id, unrep?.id]).size).toBe(5);
	expect(unrep?.subagentHandoff?.receipt).toMatchObject({ isUnreported: true, summary: UNREPORTED_SUMMARY });
	expect(
		projectReceiptRow(
			{ ...base, runId: "run-1", handoffId: "ho-1", childSessionId: "c-1", createdAt: 2100 },
			"q",
			projectDir,
		),
	).toBeUndefined();
	expect(
		projectReceiptRow(
			{ ...base, runId: "run-1", handoffId: "ho-1", childSessionId: "c-1", createdAt: 2100 },
			"p-1",
			"/other",
		),
	).toBeUndefined();
});

it("prevents SubagentSnapshotTracker revision downgrade on out-of-order receipt", () => {
	const projectDir = makeTempDir("drone-rev-proj-");
	const base = {
		v: 1,
		parentSessionId: "p-1",
		cwd: projectDir,
		runId: "run-1",
		handoffId: "ho-1",
		childSessionId: "c-1",
		botId: "analysis",
		botDisplayName: "分析甲",
		outcome: "succeeded",
	};
	const tracker = new SubagentSnapshotTracker();
	const firstSnap = projectReceiptRow(
		{ ...base, revision: 2, createdAt: 2100, summary: "新版" },
		"p-1",
		projectDir,
	)?.subagentHandoff;
	const olderSnap = projectReceiptRow(
		{ ...base, revision: 1, createdAt: 2050, summary: "旧版" },
		"p-1",
		projectDir,
	)?.subagentHandoff;
	expect(firstSnap && olderSnap).toBeTruthy();
	if (firstSnap && olderSnap) {
		const newer = tracker.upsert("p-1", firstSnap);
		const kept = tracker.upsert("p-1", olderSnap);
		expect(kept.revision).toBe(2);
		expect(kept.receipt?.summary).toBe(newer.receipt?.summary);
	}
});

it("passes through whitelisted SubBotReceipt.scientificVerdict and filters invalid or missing values", () => {
	const projectDir = makeTempDir("drone-sci-verdict-proj-");
	const base = {
		v: 1,
		parentSessionId: "p-1",
		cwd: projectDir,
		runId: "run-sci",
		handoffId: "ho-sci",
		childSessionId: "c-sci",
		botId: "review",
		botDisplayName: "审稿助手",
		revision: 1,
		createdAt: 2100,
		outcome: "succeeded",
		summary: "完成统计审稿",
	};

	const validValues = ["signal_detected", "no_signal_detected", "not_tested", "not_applicable"] as const;
	for (const sv of validValues) {
		const row = projectReceiptRow({ ...base, scientificVerdict: sv }, "p-1", projectDir);
		expect(row?.subagentHandoff?.receipt?.scientificVerdict).toBe(sv);
	}

	const legacy = projectReceiptRow(base, "p-1", projectDir)?.subagentHandoff?.receipt;
	expect(legacy).toBeTruthy();
	expect(legacy?.scientificVerdict).toBeUndefined();
	expect(legacy && "scientificVerdict" in legacy).toBe(false);

	const badValues = [
		"",
		"SIGNAL_DETECTED",
		"supported",
		"exploratory",
		123,
		null,
		{ value: "signal_detected" },
	];
	for (const bad of badValues) {
		const receipt = projectReceiptRow({ ...base, scientificVerdict: bad }, "p-1", projectDir)?.subagentHandoff
			?.receipt;
		expect(receipt).toBeTruthy();
		expect(receipt?.scientificVerdict).toBeUndefined();
		expect(receipt && "scientificVerdict" in receipt).toBe(false);
	}
});

it("propagates handoff.scientificVerdict through buildReceiptPayload into projectReceiptRow", () => {
	const projectDir = makeTempDir("drone-sci-e2e-proj-");
	const agentDir = makeTempDir("drone-sci-e2e-agent-");
	const payload = buildReceiptPayload({
		run: {
			cwd: projectDir,
			parentSessionId: "p-1",
			runId: "run-sci-e2e",
			sessionId: "c-sci-e2e",
			handoffId: "ho-sci-e2e",
			from: "main",
			to: "review",
			revision: 1,
			state: "finished",
			outcome: "succeeded",
			finishedAt: "2026-12-26T08:00:00.000Z",
		},
		handoff: {
			v: 2,
			id: "ho-sci-e2e",
			runId: "run-sci-e2e",
			rootRunId: "run-sci-e2e",
			botId: "review",
			isReview: true,
			bundledReview: true,
			verdict: "pass",
			scientificVerdict: "no_signal_detected",
			outcome: "succeeded",
			summary: "零假设检验未检出信号",
			evidence: [],
			findings: [],
			droppedWithoutEvidence: 0,
			candidates: [],
			reviewedFiles: [],
			signed: true,
			createdAt: "2026-12-26T08:00:00.000Z",
		},
		verification: "signed",
		agentDir,
	});
	const projected = projectReceiptRow(payload, "p-1", projectDir)?.subagentHandoff?.receipt;
	expect(projected?.scientificVerdict).toBe("no_signal_detected");
});
