import type { SessionEvent } from "@drone/shared";
import { expect, it, vi } from "vitest";
import type { BackendServices } from "../create-backend";
import { bridgeBackendEvents } from "./events-bridge";
import { TURN_TIMING_CUSTOM_TYPE, TurnTimingTracker } from "./events-bridge-timing";

it("tracks firstTokenMs, thinkingMs, toolArgsMs, and outputMs across multi-step turns", () => {
	let clock = 10_000;
	const tracker = new TurnTimingTracker(() => clock);

	expect(tracker.observe("s1", { type: "agent_start" })).toBeNull();
	clock += 250; // 250ms waiting for first token
	tracker.observe("s1", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } as never,
	} as never);
	clock += 600; // 600ms thinking
	tracker.observe("s1", {
		type: "message_update",
		assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } as never,
	} as never);
	tracker.observe("s1", {
		type: "message_update",
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 1 } as never,
	} as never);
	clock += 350; // 350ms generating tool args
	tracker.observe("s1", {
		type: "message_update",
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 1 } as never,
	} as never);
	tracker.observe("s1", {
		type: "tool_execution_start",
		toolCallId: "tc1",
		toolName: "bash",
		args: {},
	} as never);
	clock += 2000; // tool execution time must NOT leak into model timing
	tracker.observe("s1", {
		type: "tool_execution_end",
		toolCallId: "tc1",
		toolName: "bash",
		result: {},
		isError: false,
	} as never);
	clock += 150; // 150ms second-request TTFT
	tracker.observe("s1", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "Done", contentIndex: 0 } as never,
	} as never);
	clock += 450; // 450ms output generation
	tracker.observe("s1", {
		type: "message_update",
		assistantMessageEvent: { type: "text_end", contentIndex: 0 } as never,
	} as never);

	// Retry does not flush prematurely
	expect(tracker.observe("s1", { type: "agent_end", willRetry: true, messages: [] } as never)).toBeNull();

	const record = tracker.observe("s1", { type: "agent_end", messages: [] } as never);
	expect(record).toEqual({
		firstTokenMs: 400,
		thinkingMs: 600,
		toolArgsMs: 350,
		outputMs: 450,
		ts: clock,
	});
	// Idempotent after settlement
	expect(tracker.observe("s1", { type: "agent_settled" } as never)).toBeNull();
});

it("persists drone:turn_timing via backend.sessions.appendCustomEntry on terminal agent_end", () => {
	let listener: ((sessionId: string, event: SessionEvent) => void) | undefined;
	const appendCustomEntry = vi.fn();
	const backend = {
		sessions: {
			onEvent: (fn: (sessionId: string, event: SessionEvent) => void) => {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
			appendCustomEntry,
		},
	} as unknown as Partial<BackendServices>;

	vi.useFakeTimers();
	try {
		vi.setSystemTime(new Date("2026-12-16T00:00:00.000Z"));
		const detach = bridgeBackendEvents(backend, () => undefined);
		listener?.("s-persist", { type: "agent_start" });
		vi.advanceTimersByTime(120);
		listener?.("s-persist", {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "Hi", contentIndex: 0 } as never,
		} as never);
		vi.advanceTimersByTime(280);
		listener?.("s-persist", { type: "agent_end", messages: [] } as never);

		expect(appendCustomEntry).toHaveBeenCalledTimes(1);
		expect(appendCustomEntry).toHaveBeenCalledWith(
			"s-persist",
			TURN_TIMING_CUSTOM_TYPE,
			expect.objectContaining({ firstTokenMs: 120, outputMs: 280, thinkingMs: 0, toolArgsMs: 0 }),
		);
		detach();
	} finally {
		vi.useRealTimers();
	}
});

it("flushes active phase on willRetry backoff and isolates appendCustomEntry failures from settlement", () => {
	let clock = 50_000;
	const tracker = new TurnTimingTracker(() => clock);
	tracker.observe("s-retry", { type: "agent_start" });
	clock += 100;
	tracker.observe("s-retry", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "part", contentIndex: 0 } as never,
	} as never);
	clock += 200;
	// Mid-stream retry triggers backoff: 5s wait must NOT inflate outputMs.
	expect(
		tracker.observe("s-retry", { type: "agent_end", willRetry: true, messages: [] } as never),
	).toBeNull();
	clock += 5000;
	tracker.observe("s-retry", { type: "agent_start" });
	clock += 150;
	tracker.observe("s-retry", {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "done", contentIndex: 0 } as never,
	} as never);
	clock += 300;
	expect(tracker.observe("s-retry", { type: "agent_end", messages: [] } as never)).toEqual({
		firstTokenMs: 250,
		thinkingMs: 0,
		toolArgsMs: 0,
		outputMs: 500,
		ts: clock,
	});

	let listener: ((sessionId: string, event: SessionEvent) => void) | undefined;
	const emitted: unknown[] = [];
	const backend = {
		sessions: {
			onEvent: (fn: (sessionId: string, event: SessionEvent) => void) => {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
			appendCustomEntry: () => {
				throw new Error("disk full");
			},
		},
	} as unknown as Partial<BackendServices>;

	vi.useFakeTimers();
	try {
		vi.setSystemTime(new Date("2026-12-16T01:00:00.000Z"));
		const detach = bridgeBackendEvents(backend, (ev) => emitted.push(ev));
		listener?.("s-throw", { type: "agent_start" });
		vi.advanceTimersByTime(100);
		listener?.("s-throw", {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "ok", contentIndex: 0 } as never,
		} as never);
		vi.advanceTimersByTime(100);
		expect(() => listener?.("s-throw", { type: "agent_end", messages: [] } as never)).not.toThrow();
		expect(emitted.some((e) => (e as { type?: string; done?: boolean }).done === true)).toBe(true);
		detach();
	} finally {
		vi.useRealTimers();
	}
});
