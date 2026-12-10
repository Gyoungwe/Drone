import type { EventBus } from "../session-engine/sdk";

const CHILD_ORIGIN_CHANNELS = new Set([
	"pi-bots:session.spawn/v1",
	"pi-bots:run.state/v1",
	"pi-bots:run.settled/v1",
	"pi-core:ask.request/v1",
	"pi-core:ask/v1",
	"pi-lab-tools:remote-policy/v1",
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
		on: (channel, handler) => parent.on(channel, handler),
		emit: (channel, payload) =>
			parent.emit(
				channel,
				CHILD_ORIGIN_CHANNELS.has(channel) ? markChildCaller(payload, callerSessionId) : payload,
			),
	};
}

/** Read the host-private sender identity associated with an event payload. */
export function getChildEventCaller(payload: unknown): string | undefined {
	return payload !== null && typeof payload === "object" ? childCallers.get(payload) : undefined;
}
