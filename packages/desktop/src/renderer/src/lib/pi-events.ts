import type { DispatchEvent, HandoffRecord, PiApi, SessionEvent } from "@drone/shared";
import { getPi } from "../api";

type SessionEventPayload = { sessionId: string; event: SessionEvent };
type HandoffPayload = { handoff: HandoffRecord };
type DispatchPayload = { event: DispatchEvent };

interface ChannelEntry<T> {
	fn: (payload: T) => void;
}

interface Channel<T> {
	listeners: Set<ChannelEntry<T>>;
	unsubscribe: (() => void) | null;
}

interface PiEventHub {
	sessionEvent: Channel<SessionEventPayload>;
	handoffChanged: Channel<HandoffPayload>;
	dispatchChanged: Channel<DispatchPayload>;
	itemsChanged: Channel<unknown>;
}

const hubs = new WeakMap<object, PiEventHub>();

function createChannel<T>(): Channel<T> {
	return { listeners: new Set(), unsubscribe: null };
}

function getHub(pi: PiApi): PiEventHub {
	let hub = hubs.get(pi);
	if (!hub) {
		hub = {
			sessionEvent: createChannel<SessionEventPayload>(),
			handoffChanged: createChannel<HandoffPayload>(),
			dispatchChanged: createChannel<DispatchPayload>(),
			itemsChanged: createChannel<unknown>(),
		};
		hubs.set(pi, hub);
	}
	return hub;
}

function subscribeChannel<T>(
	channel: Channel<T>,
	register: (emit: (payload: T) => void) => () => void,
	listener: (payload: T) => void,
): () => void {
	const entry: ChannelEntry<T> = { fn: listener };
	channel.listeners.add(entry);
	if (!channel.unsubscribe) {
		try {
			const off = register((payload) => {
				for (const current of [...channel.listeners]) {
					if (channel.listeners.has(current)) current.fn(payload);
				}
			});
			channel.unsubscribe = typeof off === "function" ? off : () => undefined;
		} catch (error) {
			channel.listeners.delete(entry);
			throw error;
		}
	}
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		channel.listeners.delete(entry);
		if (channel.listeners.size === 0 && channel.unsubscribe) {
			const off = channel.unsubscribe;
			channel.unsubscribe = null;
			off();
		}
	};
}

/** 统一分发 pi.onEvent：多处 hook 共享同一条底层 IPC 订阅，最后一个退订时才解绑。 */
export function subscribeSessionEvent(listener: (payload: SessionEventPayload) => void): () => void {
	const pi = getPi();
	if (typeof pi?.onEvent !== "function") return () => undefined;
	return subscribeChannel(getHub(pi).sessionEvent, (emit) => pi.onEvent(emit), listener);
}

/** 统一分发 pi.onHandoffChanged。 */
export function subscribeHandoffChanged(listener: (payload: HandoffPayload) => void): () => void {
	const pi = getPi();
	if (typeof pi?.onHandoffChanged !== "function") return () => undefined;
	return subscribeChannel(getHub(pi).handoffChanged, (emit) => pi.onHandoffChanged(emit), listener);
}

/** 统一分发 pi.onDispatchChanged。 */
export function subscribeDispatchChanged(listener: (payload: DispatchPayload) => void): () => void {
	const pi = getPi();
	if (typeof pi?.onDispatchChanged !== "function") return () => undefined;
	return subscribeChannel(getHub(pi).dispatchChanged, (emit) => pi.onDispatchChanged(emit), listener);
}

/** 统一分发 pi.onItemsChanged。 */
export function subscribeItemsChanged(listener: () => void): () => void {
	const pi = getPi();
	if (typeof pi?.onItemsChanged !== "function") return () => undefined;
	return subscribeChannel(
		getHub(pi).itemsChanged,
		(emit) => pi.onItemsChanged(() => emit(undefined)),
		() => listener(),
	);
}
