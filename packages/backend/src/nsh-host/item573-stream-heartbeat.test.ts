import { ROUTE_HINT_CUSTOM_TYPE, type SessionEvent } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { BackendServices } from "../create-backend";
import { SessionControlService } from "../services/session-control";
import { SessionEventService } from "../services/session-events";
import { slimMessageUpdate } from "../session/event-slim";
import { EventRateTracker } from "../session/rates";
import { SessionRegistry } from "../session/registry";
import { StreamGuard } from "../session/stream-guard";
import { SessionTraces } from "../session/traces";
import { routing } from "./conversation-trace";
import { bridgeBackendEvents } from "./events-bridge";
import {
	SessionHeartbeatTracker,
	sanitizeHeartbeatText,
	TOOL_UPDATE_THROTTLE_MS,
} from "./events-bridge-heartbeat";
import type { DroneEvent, ProcessTraceStep } from "./types";

type ToolStageTraceEvent = Extract<DroneEvent, { type: "tool_stage" }> & {
	messageId?: string;
	steps?: ProcessTraceStep[];
};

const isStepStage = (e: DroneEvent): e is ToolStageTraceEvent =>
	e.type === "tool_stage" && "steps" in e && Array.isArray(e.steps) && e.steps.length > 0;
const baseRoute = {
	domains: ["lab-engineering"],
	source: "jev" as const,
	engine: "laya-local" as const,
	named: [],
	confidence: 0.9,
	text: "hint text",
};
const routeHintMsg = (latencyMs: number, timestamp: number) => ({
	role: "custom",
	customType: ROUTE_HINT_CUSTOM_TYPE,
	content: baseRoute.text,
	details: { v: 1, ...baseRoute, latencyMs },
	timestamp,
});

const noop = () => undefined;

afterEach(() => vi.useRealTimers());

function createBridgeFixture() {
	let listener: ((sessionId: string, event: SessionEvent) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const messageIds = new Map<string, string>();
	const onEvent = (fn: (sessionId: string, event: SessionEvent) => void) => {
		listener = fn;
		return () => {
			listener = undefined;
		};
	};
	const detach = bridgeBackendEvents(
		{ sessions: { onEvent } } as unknown as Partial<BackendServices>,
		(event) => emitted.push(event),
		messageIds,
	);
	return {
		emit: (sessionId: string, event: SessionEvent) => listener?.(sessionId, event),
		emitted,
		messageIds,
		detach,
	};
}

function createClockPipeline() {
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
		session: { sessionId: "s-clock", isStreaming: true, isCompacting: false } as never,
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
	const emitted: DroneEvent[] = [];
	const detach = bridgeBackendEvents(
		{ sessions: { onEvent: (fn) => events.onEvent(fn) } } as Partial<BackendServices>,
		(ev) => emitted.push(ev),
	);
	return { events, control, emitted, detach };
}

it("retains contentIndex on thinking_start/end and text_start/end while stripping snapshots", () => {
	for (const type of ["thinking_start", "thinking_end", "text_start", "text_end"] as const) {
		const slim = slimMessageUpdate({
			type: "message_update",
			message: { content: ["huge-snapshot"] },
			assistantMessageEvent: { type, contentIndex: 2, partial: { content: ["dup"] } },
		} as unknown as SessionEvent) as unknown as {
			assistantMessageEvent: Record<string, unknown>;
			message?: unknown;
		};
		expect(slim.message).toBeUndefined();
		expect(slim.assistantMessageEvent).toEqual({ type, contentIndex: 2 });
	}
	const idx0 = slimMessageUpdate({
		type: "message_update",
		assistantMessageEvent: { type: "thinking_start", contentIndex: 0, partial: {} },
	} as unknown as SessionEvent) as unknown as { assistantMessageEvent: Record<string, unknown> };
	expect(idx0.assistantMessageEvent).toEqual({ type: "thinking_start", contentIndex: 0 });
	const noIdx = slimMessageUpdate({
		type: "message_update",
		assistantMessageEvent: { type: "start", partial: {} },
	} as unknown as SessionEvent) as unknown as { assistantMessageEvent: Record<string, unknown> };
	expect(noIdx.assistantMessageEvent).toEqual({ type: "start" });
});

it("shares a single stepId across slimmed thinking_start/delta/end", () => {
	vi.useFakeTimers();
	vi.setSystemTime(10_000);
	const { emit, emitted, messageIds, detach } = createBridgeFixture();
	emit("s1", { type: "agent_start" });
	const msgId = messageIds.get("s1");
	emit("s1", {
		type: "message_start",
		message: { role: "assistant", content: [], timestamp: 500 } as never,
	});
	emit(
		"s1",
		slimMessageUpdate({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_start", contentIndex: 1, partial: {} },
		} as unknown as SessionEvent),
	);
	vi.setSystemTime(12_500);
	emit(
		"s1",
		slimMessageUpdate({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta: "核对协议" },
		} as unknown as SessionEvent),
	);
	vi.setSystemTime(14_000);
	emit(
		"s1",
		slimMessageUpdate({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_end", contentIndex: 1, partial: {} },
		} as unknown as SessionEvent),
	);
	const steps = emitted
		.filter((e): e is ToolStageTraceEvent => e.type === "tool_stage")
		.flatMap((e) => e.steps ?? []);
	expect(steps).toHaveLength(3);
	expect(steps.map((s) => s.id)).toEqual([
		`think-${msgId}-1-500`,
		`think-${msgId}-1-500`,
		`think-${msgId}-1-500`,
	]);
	expect(steps.map((s) => s.status)).toEqual(["running", "running", "done"]);
	expect(steps[2]).toMatchObject({ durationMs: 4000, detail: "核对协议" });
	detach();
});

it("keeps a single stepId even when legacy thinking_start/end omit contentIndex", () => {
	const { emit, emitted, messageIds, detach } = createBridgeFixture();
	emit("s-leg", { type: "agent_start" });
	const msgId = messageIds.get("s-leg");
	emit("s-leg", {
		type: "message_start",
		message: { role: "assistant", content: [], timestamp: 7 } as never,
	});
	emit("s-leg", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_start" },
	} as unknown as SessionEvent);
	emit("s-leg", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "旧事件思考" },
	} as unknown as SessionEvent);
	emit("s-leg", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_end" },
	} as unknown as SessionEvent);
	const steps = emitted
		.filter((e): e is ToolStageTraceEvent => e.type === "tool_stage")
		.flatMap((e) => e.steps ?? []);
	expect(steps.map((s) => s.id)).toEqual([`think-${msgId}-0-7`, `think-${msgId}-0-7`, `think-${msgId}-0-7`]);
	expect(steps.at(-1)).toMatchObject({ status: "done", detail: "旧事件思考" });
	detach();
});

it("maps model_wait lifecycle events without leaking secrets", () => {
	const { emit, emitted, detach } = createBridgeFixture();
	emit("s1", { type: "agent_start" });
	emit("s1", { type: "model_wait", status: "waiting", lastActivityAt: 1, timeoutMs: 300_000 });
	emit("s1", { type: "model_wait", status: "resumed", lastActivityAt: 1, timeoutMs: 300_000 });
	emit("s1", { type: "model_wait", status: "timed-out", lastActivityAt: 1, timeoutMs: 300_000 });
	emit("s1", {
		type: "model_wait",
		status: "stop-failed",
		lastActivityAt: 1,
		timeoutMs: 300_000,
		errorMessage: "abort failed token=supersecret123",
	});
	const stages = emitted.filter((e): e is ToolStageTraceEvent => e.type === "tool_stage");
	expect(stages.map((s) => ({ phase: s.phase, stage: s.stage }))).toEqual([
		{ phase: "running", stage: "等待模型响应…" },
		{ phase: "running", stage: "等待模型响应（已静默 >60s）" },
		{ phase: "running", stage: "模型已恢复响应" },
		{ phase: "error", stage: "等待模型响应超时，请重试" },
		{ phase: "error", stage: "abort failed token=[REDACTED]" },
	]);
	expect(JSON.stringify(stages)).not.toContain("supersecret123");
	detach();
});

it("maps auto_retry lifecycle events without leaking secrets", () => {
	const { emit, emitted, detach } = createBridgeFixture();
	emit("s1", { type: "agent_start" });
	emit("s1", {
		type: "auto_retry_start",
		attempt: 2,
		maxAttempts: 3,
		delayMs: 1000,
	} as unknown as SessionEvent);
	emit("s1", { type: "auto_retry_end", success: true } as unknown as SessionEvent);
	emit("s1", {
		type: "auto_retry_end",
		success: false,
		finalError: "ECONNRESET Bearer sk-secret-abcdef1234567890",
	} as unknown as SessionEvent);
	const stages = emitted.filter((e): e is ToolStageTraceEvent => e.type === "tool_stage");
	expect(stages.map((s) => ({ phase: s.phase, stage: s.stage }))).toEqual([
		{ phase: "running", stage: "等待模型响应…" },
		{ phase: "running", stage: "连接中断，正在自动重试 (2/3)…" },
		{ phase: "running", stage: "连接已恢复，等待模型响应…" },
		{ phase: "error", stage: "ECONNRESET Bearer [REDACTED]" },
	]);
	expect(JSON.stringify(stages)).not.toContain("sk-secret-abcdef1234567890");
	detach();
});

it("throttles and sanitizes tool_execution_update summaries per session and tool call", () => {
	let now = 1_000;
	const tracker = new SessionHeartbeatTracker({
		throttleMs: TOOL_UPDATE_THROTTLE_MS,
		now: () => now,
	});
	expect(sanitizeHeartbeatText("\u001b[32m  \nUploading /Users/alice/data.tar password=abc\nline2")).toBe(
		"Uploading [本地路径] password=[REDACTED]",
	);
	const makeUpdate = (toolCallId: string, text: string) =>
		({
			type: "tool_execution_update",
			toolCallId,
			toolName: "codemode",
			partialResult: { content: [{ type: "text", text }] },
		}) as unknown as SessionEvent;

	const first = tracker.mapEvent(
		"s1",
		"m1",
		makeUpdate("c1", "ssh uploading 10%\nsecond line"),
		new Map([["c1", { code: "ssh host" }]]),
	);
	expect(first?.type).toBe("tool_stage");
	expect((first as ToolStageTraceEvent).steps?.[0]).toMatchObject({
		id: "c1",
		status: "running",
		detail: "ssh host\nssh uploading 10%",
	});
	now = 2_000;
	expect(tracker.mapEvent("s1", "m1", makeUpdate("c1", "ssh uploading 25%"))).toBeNull();
	// Different toolCallId is throttled independently
	expect(tracker.mapEvent("s1", "m1", makeUpdate("c2", "ssh uploading step B"))).not.toBeNull();
	now = 2_600;
	// Identical summary is skipped even after interval
	expect(tracker.mapEvent("s1", "m1", makeUpdate("c1", "ssh uploading 10%"))).toBeNull();
	const next = tracker.mapEvent("s1", "m1", makeUpdate("c1", "ssh uploading 80%"));
	expect((next as ToolStageTraceEvent).steps?.[0]?.detail).toBe("ssh uploading 80%");
	// Ending the tool clears its throttle state so a reused id emits immediately
	tracker.onToolExecutionEnd("s1", "c1");
	expect(tracker.mapEvent("s1", "m1", makeUpdate("c1", "ssh uploading 1%"))).not.toBeNull();
});

it("emits a single post-tool wait heartbeat on turn_start/message_start and preserves runClock", () => {
	const { events, control, emitted, detach } = createClockPipeline();
	const emit = (ev: unknown) => events.emit("s-clock", ev as SessionEvent);
	const assistantStart = (timestamp: number) => ({
		type: "message_start",
		message: { role: "assistant", content: [], timestamp },
	});
	emit({ type: "agent_start" });
	const run = control.listActiveSessionRuntime()[0];
	expect(run?.activeRunId).toBeTruthy();
	expect(run?.runStartedAt).toBeGreaterThan(0);

	emit({ type: "turn_start" });
	emit(assistantStart(10));
	expect(emitted.filter((e) => e.type === "tool_stage")).toHaveLength(1);

	emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "codemode", args: { code: "ssh run" } });
	emit({
		type: "tool_execution_update",
		toolCallId: "t1",
		toolName: "codemode",
		partialResult: { content: [{ type: "text", text: "connected" }] },
	});
	emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "codemode", isError: false, result: {} });
	emit({ type: "turn_start" });
	emit(assistantStart(20));
	emit({ type: "model_wait", status: "waiting", lastActivityAt: 20, timeoutMs: 300_000 });
	emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 500 });

	const stages = emitted.filter((e): e is ToolStageTraceEvent => e.type === "tool_stage");
	expect(stages.filter((s) => s.stage === "等待模型响应…")).toHaveLength(2);
	for (const stage of stages) {
		expect(stage.activeRunId).toBe(run?.activeRunId);
		expect(stage.runStartedAt).toBe(run?.runStartedAt);
	}
	detach();
});

it("wakes frontend on backend-initiated agent_start before drone-route-hint and 131s silence", () => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
	const { events, control, emitted, detach } = createClockPipeline();
	const emit = (ev: unknown) => events.emit("s-clock", ev as SessionEvent);
	emit({ type: "agent_start" });
	const run = control.listActiveSessionRuntime()[0];
	emit({ type: "turn_start" });
	emit({ type: "message_start", message: { role: "assistant", content: [], timestamp: 1_000_000 } });
	emit({ type: "message_end", message: routeHintMsg(420, 1_000_100) });
	vi.advanceTimersByTime(60_000);
	emit({ type: "model_wait", status: "waiting", lastActivityAt: 1_000_100, timeoutMs: 300_000 });
	vi.advanceTimersByTime(71_000);
	emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });

	const stages = emitted.filter((e): e is ToolStageTraceEvent => e.type === "tool_stage");
	expect(stages.map((s) => ({ phase: s.phase, stage: s.stage }))).toEqual([
		{ phase: "running", stage: "等待模型响应…" },
		{ phase: "done", stage: "任务分配" },
		{ phase: "running", stage: "等待模型响应（已静默 >60s）" },
		{ phase: "running", stage: "思考中" },
	]);
	const firstMessageId = stages[0]?.messageId;
	expect(firstMessageId).toBeTruthy();
	for (const stage of stages) {
		expect(stage.messageId).toBe(firstMessageId);
		expect(stage.activeRunId).toBe(run?.activeRunId);
		expect(stage.runStartedAt).toBe(run?.runStartedAt);
	}
	detach();
});

it("copies valid latencyMs into durationMs in routing() and live message_end events", () => {
	expect(routing({ ...baseRoute, latencyMs: 4646.4 }).durationMs).toBe(4646);
	expect(routing({ ...baseRoute, latencyMs: -5 }).durationMs).toBeUndefined();
	expect(routing({ ...baseRoute, latencyMs: Number.NaN }).durationMs).toBeUndefined();
	expect("durationMs" in routing(baseRoute)).toBe(false);

	const { emit, emitted, detach } = createBridgeFixture();
	emit("s1", { type: "agent_start" });
	emit("s1", { type: "message_end", message: routeHintMsg(4646, 100) } as unknown as SessionEvent);
	const stage = emitted.find(isStepStage);
	expect(stage?.steps?.[0]).toMatchObject({
		id: "route",
		kind: "jev",
		durationMs: 4646,
		domains: ["lab-engineering"],
	});
	detach();
});
