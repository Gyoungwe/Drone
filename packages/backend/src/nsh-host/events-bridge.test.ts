import type { SessionEvent } from "@drone/shared";
import { expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { bridgeBackendEvents } from "./events-bridge";
import type { DroneEvent, ProcessTraceStep } from "./types";

type ToolStageTraceEvent = Extract<DroneEvent, { type: "tool_stage" }> & {
	messageId?: string;
	steps?: ProcessTraceStep[];
};

function isThinkingDone(event: DroneEvent, sessionId: string, messageId?: string, detail?: string): boolean {
	if (event.type !== "tool_stage" || event.sessionId !== sessionId) return false;
	const trace = event as ToolStageTraceEvent;
	if (messageId && trace.messageId !== messageId) return false;
	return Boolean(
		trace.steps?.some(
			(s) => s.kind === "thinking" && s.status === "done" && (detail === undefined || s.detail === detail),
		),
	);
}

function createBridgeFixture() {
	let listener: ((sessionId: string, event: SessionEvent) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const messageIds = new Map<string, string>();
	const backend = {
		sessions: {
			onEvent: (fn: (sessionId: string, event: SessionEvent) => void) => {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
		},
	} as unknown as Partial<BackendServices>;
	const detach = bridgeBackendEvents(backend, (event) => emitted.push(event), messageIds);
	return {
		emit: (sessionId: string, event: SessionEvent) => listener?.(sessionId, event),
		emitted,
		messageIds,
		detach,
	};
}

it("assigns distinct fresh messageIds to consecutive backend-initiated wakeups without sessions.send", () => {
	const { emit, emitted, messageIds, detach } = createBridgeFixture();

	// First proactive wakeup (starts with agent_start)
	emit("s1", { type: "agent_start" });
	emit("s1", {
		type: "message_start",
		message: { role: "assistant", content: [], timestamp: 100 } as never,
	});
	emit("s1", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "First wakeup", contentIndex: 0 } as never,
	} as never);
	emit("s1", { type: "agent_end", messages: [] } as never);

	// Second proactive wakeup (even if starting directly at message_start)
	emit("s1", {
		type: "message_start",
		message: { role: "assistant", content: [], timestamp: 200 } as never,
	});
	emit("s1", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "Second wakeup", contentIndex: 0 } as never,
	} as never);
	emit("s1", { type: "agent_end", messages: [] } as never);

	const deltas = emitted.filter(
		(event): event is Extract<DroneEvent, { type: "stream_delta" }> => event.type === "stream_delta",
	);
	expect(deltas).toHaveLength(4);
	const firstId = deltas[0]?.messageId;
	const secondId = deltas[2]?.messageId;
	expect(firstId).toBeTruthy();
	expect(secondId).toBeTruthy();
	expect(firstId).not.toBe("msg_s1");
	expect(secondId).not.toBe("msg_s1");
	expect(firstId).not.toBe(secondId);
	expect(deltas[1]?.messageId).toBe(firstId);
	expect(deltas[1]?.done).toBe(true);
	expect(deltas[3]?.messageId).toBe(secondId);
	expect(deltas[3]?.done).toBe(true);
	expect(messageIds.has("s1")).toBe(false);
	detach();
});

it("preserves an explicit messageId set by sessions.send", () => {
	const { emit, emitted, messageIds, detach } = createBridgeFixture();
	messageIds.set("s2", "explicit-msg-id");
	emit("s2", { type: "agent_start" });
	emit("s2", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "Hello", contentIndex: 0 } as never,
	} as never);
	emit("s2", { type: "agent_end", messages: [] } as never);

	const deltas = emitted.filter(
		(event): event is Extract<DroneEvent, { type: "stream_delta" }> => event.type === "stream_delta",
	);
	expect(deltas.map((d) => d.messageId)).toEqual(["explicit-msg-id", "explicit-msg-id"]);
	expect(messageIds.has("s2")).toBe(false);
	detach();
});

it("isolates interleaved dual sessions across thinking, tools, and agent_end", () => {
	const { emit, emitted, messageIds, detach } = createBridgeFixture();

	emit("sA", { type: "agent_start" });
	emit("sB", { type: "agent_start" });
	// agent_start must not emit blank stream_delta frames
	expect(emitted.filter((e) => e.type === "stream_delta")).toHaveLength(0);

	const idA = messageIds.get("sA");
	const idB = messageIds.get("sB");
	expect(idA).toBeTruthy();
	expect(idB).toBeTruthy();
	expect(idA).not.toBe(idB);

	emit("sA", { type: "message_start", message: { role: "assistant", content: [], timestamp: 10 } as never });
	emit("sB", { type: "message_start", message: { role: "assistant", content: [], timestamp: 20 } as never });
	emit("sA", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } as never,
	} as never);
	emit("sB", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } as never,
	} as never);
	emit("sB", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "B reasoning" } as never,
	} as never);

	emit("sA", {
		type: "tool_execution_start",
		toolCallId: "tA",
		toolName: "read",
		args: { path: "a.ts" },
	} as never);
	emit("sA", {
		type: "tool_execution_end",
		toolCallId: "tA",
		toolName: "read",
		isError: false,
		result: {},
	} as never);
	emit("sA", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "Answer A", contentIndex: 1 } as never,
	} as never);
	emit("sA", { type: "agent_end", messages: [] } as never);

	// Ending A must only clear A and must not finalize or clear B
	expect(messageIds.has("sA")).toBe(false);
	expect(messageIds.get("sB")).toBe(idB);
	expect(emitted.some((e) => isThinkingDone(e, "sB"))).toBe(false);

	// B continues streaming and finishes cleanly with its own dangling thinking finalized
	emit("sB", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "Answer B", contentIndex: 1 } as never,
	} as never);
	emit("sB", { type: "agent_end", messages: [] } as never);

	expect(messageIds.has("sB")).toBe(false);
	const deltasA = emitted.filter(
		(e): e is Extract<DroneEvent, { type: "stream_delta" }> =>
			e.type === "stream_delta" && e.sessionId === "sA",
	);
	const deltasB = emitted.filter(
		(e): e is Extract<DroneEvent, { type: "stream_delta" }> =>
			e.type === "stream_delta" && e.sessionId === "sB",
	);
	expect(deltasA).toEqual([
		{ type: "stream_delta", sessionId: "sA", messageId: idA, delta: "Answer A" },
		{ type: "stream_delta", sessionId: "sA", messageId: idA, delta: "", done: true },
	]);
	expect(deltasB).toEqual([
		{ type: "stream_delta", sessionId: "sB", messageId: idB, delta: "Answer B" },
		{ type: "stream_delta", sessionId: "sB", messageId: idB, delta: "", done: true },
	]);
	expect(emitted.some((e) => isThinkingDone(e, "sB", idB, "B reasoning"))).toBe(true);
	detach();
});

it("finalizes thinking and emits stream_delta(done) when agent_settled arrives without agent_end", () => {
	const { emit, emitted, messageIds, detach } = createBridgeFixture();

	emit("s3", { type: "agent_start" });
	const msgId = messageIds.get("s3");
	expect(msgId).toBeTruthy();

	emit("s3", { type: "message_start", message: { role: "assistant", content: [], timestamp: 300 } as never });
	emit("s3", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } as never,
	} as never);
	emit("s3", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "aborted mid-thought" } as never,
	} as never);
	emit("s3", { type: "agent_settled", aborted: true } as never);
	// Repeated agent_settled must stay idempotent
	emit("s3", { type: "agent_settled", aborted: true } as never);

	expect(messageIds.has("s3")).toBe(false);
	const deltas = emitted.filter(
		(e): e is Extract<DroneEvent, { type: "stream_delta" }> => e.type === "stream_delta",
	);
	expect(deltas).toEqual([
		{ type: "stream_delta", sessionId: "s3", messageId: msgId, delta: "", done: true },
	]);
	expect(emitted.some((e) => isThinkingDone(e, "s3", msgId, "aborted mid-thought"))).toBe(true);
	detach();
});

it("keeps agent_settled idempotent after a normal agent_end", () => {
	const { emit, emitted, messageIds, detach } = createBridgeFixture();

	emit("s4", { type: "agent_start" });
	const msgId = messageIds.get("s4");
	emit("s4", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "Done", contentIndex: 0 } as never,
	} as never);
	emit("s4", { type: "agent_end", messages: [] } as never);
	emit("s4", { type: "agent_settled", aborted: false } as never);

	expect(messageIds.has("s4")).toBe(false);
	const deltas = emitted.filter(
		(e): e is Extract<DroneEvent, { type: "stream_delta" }> => e.type === "stream_delta",
	);
	expect(deltas).toEqual([
		{ type: "stream_delta", sessionId: "s4", messageId: msgId, delta: "Done" },
		{ type: "stream_delta", sessionId: "s4", messageId: msgId, delta: "", done: true },
	]);
	detach();
});

it("emits terminal stream_delta(done) and finalizes dangling thinking on agent_settled even without agent_start or messageIds", () => {
	const { emit, emitted, messageIds, detach } = createBridgeFixture();

	// Mid-stream attach / subscribe without agent_start or message_start(assistant)
	emit("s5", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } as never,
	} as never);
	emit("s5", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "mid-stream thought" } as never,
	} as never);
	expect(messageIds.has("s5")).toBe(false);

	emit("s5", { type: "agent_settled", aborted: true } as never);
	// Repeated agent_settled must stay idempotent
	emit("s5", { type: "agent_settled", aborted: true } as never);

	// Tool-only mid-stream session without agent_start must also settle cleanly
	emit("s6", {
		type: "tool_execution_start",
		toolCallId: "t6",
		toolName: "bash",
		args: { command: "ls" },
	} as never);
	expect(messageIds.has("s6")).toBe(false);
	emit("s6", { type: "agent_settled", aborted: true } as never);
	emit("s6", { type: "agent_settled", aborted: true } as never);

	// Idle session with zero activity must NOT emit a spurious stream_delta(done)
	emit("s-idle", { type: "agent_settled", aborted: false } as never);

	const deltas = emitted.filter(
		(e): e is Extract<DroneEvent, { type: "stream_delta" }> => e.type === "stream_delta",
	);
	expect(deltas).toEqual([
		{ type: "stream_delta", sessionId: "s5", messageId: "msg_s5", delta: "", done: true },
		{ type: "stream_delta", sessionId: "s6", messageId: "msg_s6", delta: "", done: true },
	]);
	expect(emitted.some((e) => isThinkingDone(e, "s5", "msg_s5", "mid-stream thought"))).toBe(true);
	detach();
});

it("does not emit premature stream_delta(done) on agent_end(willRetry: true) and settles once when retry finishes", () => {
	const { emit, emitted, messageIds, detach } = createBridgeFixture();

	emit("s7", { type: "agent_start" });
	const msgId = messageIds.get("s7");
	emit("s7", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } as never,
	} as never);
	emit("s7", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "attempt 1" } as never,
	} as never);
	emit("s7", { type: "agent_end", messages: [], willRetry: true } as never);

	// Dangling thinking from attempt 1 is finalized, but session stays active (no done: true yet)
	expect(emitted.some((e) => isThinkingDone(e, "s7", msgId, "attempt 1"))).toBe(true);
	expect(emitted.filter((e) => e.type === "stream_delta")).toHaveLength(0);
	expect(messageIds.get("s7")).toBe(msgId);

	// If retry aborts via agent_settled without another agent_end, done: true is emitted once
	emit("s7", { type: "agent_settled", aborted: true } as never);
	emit("s7", { type: "agent_settled", aborted: true } as never);

	expect(messageIds.has("s7")).toBe(false);
	const deltas = emitted.filter(
		(e): e is Extract<DroneEvent, { type: "stream_delta" }> => e.type === "stream_delta",
	);
	expect(deltas).toEqual([
		{ type: "stream_delta", sessionId: "s7", messageId: msgId, delta: "", done: true },
	]);
	detach();
});
