// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const capMocks = vi.hoisted(() => ({
	isNative: false,
	addListener: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
	Capacitor: {
		isNativePlatform: () => capMocks.isNative,
		getPlatform: () => (capMocks.isNative ? "android" : "web"),
	},
}));

vi.mock("@capacitor/app", () => ({
	App: {
		addListener: capMocks.addListener,
	},
}));

import { createMobileWsTransport } from "./ws-ipc-transport";

class MockWebSocket {
	static OPEN = 1;
	static CONNECTING = 0;
	static CLOSED = 3;
	static instances: MockWebSocket[] = [];

	readyState = MockWebSocket.CONNECTING;
	sent: string[] = [];
	private listeners = new Map<string, Set<(ev: unknown) => void>>();

	constructor(public url: string) {
		MockWebSocket.instances.push(this);
	}

	addEventListener(type: string, fn: (ev: unknown) => void) {
		const set = this.listeners.get(type) ?? new Set();
		set.add(fn);
		this.listeners.set(type, set);
	}

	send(data: string) {
		this.sent.push(data);
	}

	close(code = 1000, reason = "") {
		this.readyState = MockWebSocket.CLOSED;
		this.emit("close", { code, reason });
	}

	emit(type: string, ev: unknown = {}) {
		if (type === "open") this.readyState = MockWebSocket.OPEN;
		if (type === "close") this.readyState = MockWebSocket.CLOSED;
		for (const fn of this.listeners.get(type) ?? []) fn(ev);
	}
}

beforeEach(() => {
	MockWebSocket.instances = [];
	capMocks.isNative = false;
	capMocks.addListener.mockReset();
	vi.stubGlobal("WebSocket", MockWebSocket);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("createMobileWsTransport", () => {
	it("ignores stale close events from a superseded WebSocket connection", async () => {
		const onState = vi.fn();
		const transport = createMobileWsTransport({
			gatewayOrigin: "http://127.0.0.1:4100",
			deviceToken: "tok-1",
			onConnectionStateChanged: onState,
		});

		const p1 = transport.connect();
		const ws1 = MockWebSocket.instances[0];
		if (!ws1) throw new Error("expected ws1");
		ws1.emit("open");
		ws1.emit("message", {
			data: JSON.stringify({ type: "welcome", deviceId: "d1", accessMode: "collaborate", currentSeq: 1 }),
		});
		await p1;

		// Simulate a second socket opened while ws1 hasn't fired its delayed close yet
		const p2 = transport.connect();
		const ws2 = MockWebSocket.instances[1];
		if (!ws2) throw new Error("expected ws2");
		ws2.emit("open");
		ws2.emit("message", {
			data: JSON.stringify({ type: "welcome", deviceId: "d1", accessMode: "collaborate", currentSeq: 2 }),
		});
		await p2;

		const invokePromise = transport.invoke("app:ping");
		// Now stale ws1 finally closes — must NOT kill ws2's pending invoke or ready state
		ws1.emit("close", { code: 1006, reason: "stale" });

		const sent = JSON.parse(ws2.sent.at(-1) ?? "{}") as { id: number };
		ws2.emit("message", {
			data: JSON.stringify({ type: "result", id: sent.id, ok: true, data: "pong" }),
		});
		await expect(invokePromise).resolves.toBe("pong");
		transport.disconnect();
	});
});

describe("createMobileWsTransport timeout & lifecycle", () => {
	it("rejects sendWsInvoke on timeout and cleans up pending entry", async () => {
		vi.useFakeTimers();
		const transport = createMobileWsTransport({
			gatewayOrigin: "http://127.0.0.1:4100",
			deviceToken: "tok-1",
		});
		const p = transport.connect();
		const ws = MockWebSocket.instances[0];
		if (!ws) throw new Error("expected ws");
		ws.emit("open");
		ws.emit("message", {
			data: JSON.stringify({ type: "welcome", deviceId: "d1", accessMode: "collaborate", currentSeq: 1 }),
		});
		await p;

		const pending = transport.invoke("slow:channel");
		vi.advanceTimersByTime(30_000);
		await expect(pending).rejects.toThrow(/timeout/i);
		transport.disconnect();
	});

	it("removes native Capacitor appStateChange listener if disposed before addListener resolves", async () => {
		capMocks.isNative = true;
		const remove = vi.fn(async () => undefined);
		let resolveListener!: (handle: { remove: () => Promise<void> }) => void;
		capMocks.addListener.mockReturnValue(
			new Promise((resolve) => {
				resolveListener = resolve;
			}),
		);

		const transport = createMobileWsTransport({
			gatewayOrigin: "http://127.0.0.1:4100",
			deviceToken: "tok-1",
		});
		const connectPromise = transport.connect().catch(() => undefined);
		transport.disconnect();
		await connectPromise;

		resolveListener({ remove });
		await Promise.resolve();
		await Promise.resolve();
		expect(remove).toHaveBeenCalledTimes(1);
	});
});
