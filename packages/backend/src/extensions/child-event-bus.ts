import type { EventBus } from "../session-engine/sdk";
import { ASK_USER_ANSWERED_TOPIC } from "./ask-user-memory-proposal";

const HOST_PRIVATE_CHANNELS = new Set([ASK_USER_ANSWERED_TOPIC]);
const HOST_ONLY_EMIT_CHANNELS = new Set([
	"pi-bots:session.compacted/v1",
	"pi-bots:budget.soft_limit/v1",
	"pi-bots:budget.extension/v1",
	"pi-bots:event.emit/v1",
]);

const CHILD_ORIGIN_CHANNELS = new Set([
	"pi-bots:session.spawn/v1",
	"pi-bots:run.state/v1",
	"pi-bots:run.settled/v1",
	"pi-bots:batch.settled/v1",
	"pi-core:ask/v1",
	"pi-core:memory.groom.suggested",
	"pi-lab-tools:remote-policy/v1",
	"pi-lab-tools:ssh-upload/v1",
	"pi-lab-tools:ssh-download/v1",
	"pi-lab-tools:task.updated/v1",
	"drone:slides/command/v1",
	"pi-research:credential",
	"pi-knowledge:credential",
]);
const childCallers = new WeakMap<object, string>();

function copyPayload(payload: unknown): object {
	if (Array.isArray(payload)) return [...payload];
	if (payload !== null && typeof payload === "object") return { ...payload };
	return { ...Object(payload) };
}

function markChildCaller(payload: unknown, callerSessionId: string): object {
	const target =
		payload !== null && typeof payload === "object" && !Object.isFrozen(payload)
			? payload
			: copyPayload(payload);
	childCallers.set(target, callerSessionId);
	return target;
}

/** Create a child-only view over the shared host bus and attach private sender identity to host requests. */
export function createChildEventBus(parent: EventBus, callerSessionId: string): EventBus {
	return {
		on: (channel, handler) =>
			HOST_PRIVATE_CHANNELS.has(channel) ? () => undefined : parent.on(channel, handler),
		emit: (channel, payload) => {
			if (HOST_PRIVATE_CHANNELS.has(channel) || HOST_ONLY_EMIT_CHANNELS.has(channel)) return;
			parent.emit(
				channel,
				CHILD_ORIGIN_CHANNELS.has(channel) ? markChildCaller(payload, callerSessionId) : payload,
			);
		},
	};
}

/** Read the host-private sender identity associated with an event payload. */
export function getChildEventCaller(payload: unknown): string | undefined {
	return payload !== null && typeof payload === "object" ? childCallers.get(payload) : undefined;
}
