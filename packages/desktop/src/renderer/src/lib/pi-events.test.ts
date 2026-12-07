// @vitest-environment jsdom
import type { PiApi, SessionEvent } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { subscribeDispatchChanged, subscribeItemsChanged, subscribeSessionEvent } from "./pi-events";

type SessionPayload = { sessionId: string; event: SessionEvent };

function makeMockPi() {
	let sessionEmit: ((payload: SessionPayload) => void) | null = null;
	let dispatchEmit: ((payload: { event: unknown }) => void) | null = null;
	let itemsEmit: (() => void) | null = null;
	const sessionOff = vi.fn(() => {
		sessionEmit = null;
	});
	const dispatchOff = vi.fn(() => {
		dispatchEmit = null;
	});
	const itemsOff = vi.fn(() => {
		itemsEmit = null;
	});
	const pi = {
		onEvent: vi.fn((cb: (payload: SessionPayload) => void) => {
			sessionEmit = cb;
			return sessionOff;
		}),
		onDispatchChanged: vi.fn((cb: (payload: { event: unknown }) => void) => {
			dispatchEmit = cb;
			return dispatchOff;
		}),
		onItemsChanged: vi.fn((cb: () => void) => {
			itemsEmit = cb;
			return itemsOff;
		}),
	};
	return {
		pi: pi as unknown as PiApi,
		mocks: { ...pi, sessionOff, dispatchOff, itemsOff },
		emitSession: (payload: SessionPayload) => sessionEmit?.(payload),
		emitDispatch: (payload: { event: unknown }) => dispatchEmit?.(payload),
		emitItems: () => itemsEmit?.(),
	};
}

function setWindowPi(pi: PiApi | undefined): void {
	if (pi) Reflect.set(window, "pi", pi);
	else Reflect.deleteProperty(window, "pi");
}

afterEach(() => {
	setWindowPi(undefined);
});

describe("lib/pi-events", () => {
	it("multiplexes IPC subscriptions with accurate ref-counting even for duplicate listener references", () => {
		const mock = makeMockPi();
		setWindowPi(mock.pi);
		const sharedListener = vi.fn();

		const offA = subscribeSessionEvent(sharedListener);
		const offB = subscribeSessionEvent(sharedListener);
		expect(mock.mocks.onEvent).toHaveBeenCalledTimes(1);

		const payload = { sessionId: "s1", event: { type: "agent_start" } as SessionEvent };
		mock.emitSession(payload);
		expect(sharedListener).toHaveBeenCalledTimes(2);

		// Unsubscribing A must NOT tear down B even though both passed the same function ref.
		offA();
		offA(); // idempotent
		expect(mock.mocks.sessionOff).not.toHaveBeenCalled();

		sharedListener.mockClear();
		mock.emitSession(payload);
		expect(sharedListener).toHaveBeenCalledTimes(1);

		offB();
		expect(mock.mocks.sessionOff).toHaveBeenCalledTimes(1);
	});
});

describe("lib/pi-events re-entrancy and isolation", () => {
	it("handles re-entrant unsubscribe of self and sibling listeners during emit", () => {
		const mock = makeMockPi();
		setWindowPi(mock.pi);
		const order: string[] = [];

		let offB: (() => void) | null = null;
		let offA: (() => void) | null = null;
		offA = subscribeSessionEvent(() => {
			order.push("A");
			offA?.();
			offB?.();
		});
		offB = subscribeSessionEvent(() => {
			order.push("B");
		});

		const payload = { sessionId: "s1", event: { type: "agent_start" } as SessionEvent };
		mock.emitSession(payload);

		expect(order).toEqual(["A"]);
		expect(mock.mocks.sessionOff).toHaveBeenCalledTimes(1);
	});

	it("isolates hubs across distinct window.pi instances and cleans up if register throws", () => {
		const mock1 = makeMockPi();
		const mock2 = makeMockPi();
		const seen1: string[] = [];
		const seen2: string[] = [];

		setWindowPi(mock1.pi);
		const off1 = subscribeItemsChanged(() => seen1.push("1"));

		setWindowPi(mock2.pi);
		const off2 = subscribeItemsChanged(() => seen2.push("2"));

		mock1.emitItems();
		mock2.emitItems();
		expect(seen1).toEqual(["1"]);
		expect(seen2).toEqual(["2"]);
		expect(mock1.mocks.onItemsChanged).toHaveBeenCalledTimes(1);
		expect(mock2.mocks.onItemsChanged).toHaveBeenCalledTimes(1);

		off1();
		expect(mock1.mocks.itemsOff).toHaveBeenCalledTimes(1);
		expect(mock2.mocks.itemsOff).not.toHaveBeenCalled();
		off2();
		expect(mock2.mocks.itemsOff).toHaveBeenCalledTimes(1);

		// Throwing register must not leak listener into channel.
		const failingPi = {
			onDispatchChanged: vi.fn(() => {
				throw new Error("ipc down");
			}),
		} as unknown as PiApi;
		setWindowPi(failingPi);
		expect(() => subscribeDispatchChanged(() => undefined)).toThrow("ipc down");
		expect(() => subscribeDispatchChanged(() => undefined)).toThrow("ipc down");
		expect(failingPi.onDispatchChanged).toHaveBeenCalledTimes(2);
	});
});
