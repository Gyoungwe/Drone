import type { SessionEvent } from "@drone/shared";
import { expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { bridgeBackendEvents } from "./events-bridge";
import type { DroneEvent } from "./types";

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
