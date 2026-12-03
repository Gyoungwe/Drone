import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
	power: new Map<string, () => void>(),
}));

vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: (channel: string) => mocks.handlers.delete(channel),
	},
	BrowserWindow: { fromWebContents: (sender: unknown) => (mocks.windows.has(sender) ? {} : null) },
	powerMonitor: {
		on: (event: string, listener: () => void) => mocks.power.set(event, listener),
		off: (event: string) => mocks.power.delete(event),
	},
}));

import type { BackendServices } from "@drone/backend";
import { type CatchUp, channelOf, DispatchContract, type DispatchEvent } from "@drone/shared";
import { registerDispatchIpc } from "./dispatch";

const catchUp: CatchUp = { since: 0, waiting: [], happened: [] };
const event: DispatchEvent = {
	seq: 1,
	at: 1,
	kind: "received",
	taskId: "t1",
	botId: "literature",
	botName: "literature",
	source: "channel",
	triggerId: "lab#1",
	goal: "g",
	project: null,
	decision: { score: null, threshold: null },
};

function service() {
	const listeners = new Set<(event: DispatchEvent) => void>();
	return {
		listeners,
		listEvents: vi.fn(async () => ({ events: [event], total: 1, offset: 0 })),
		catchUp: vi.fn(async () => catchUp),
		markSeen: vi.fn(async () => catchUp),
		resolve: vi.fn(async () => catchUp),
		upcoming: vi.fn(async () => []),
		resume: vi.fn(async () => undefined),
		confirmed: vi.fn(async () => undefined),
		postUserMessage: vi.fn(async () => undefined),
		onEvent: vi.fn((listener: (event: DispatchEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}),
	};
}

const call = (method: keyof typeof DispatchContract.methods, ipcEvent: unknown, ...args: unknown[]) => {
	const handler = mocks.handlers.get(channelOf(DispatchContract, method));
	if (!handler) throw new Error(`missing ${method}`);
	return handler(ipcEvent, ...args);
};

describe("dispatch IPC", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
		mocks.power.clear();
	});

	function register() {
		const dispatch = service();
		const send = vi.fn();
		const unregister = registerDispatchIpc(
			{ bots: { dispatch } } as unknown as Pick<BackendServices, "bots">,
			send,
		);
		return { dispatch, send, unregister };
	}

	it("serves the read-only queries to any caller", async () => {
		const { dispatch } = register();
		await expect(call("listDispatchEvents", {}, { limit: 10 })).resolves.toMatchObject({ total: 1 });
		await call("listUpcomingRuns", {}, { from: 0, to: 1 });
		expect(dispatch.listEvents).toHaveBeenCalledWith({ limit: 10 });
		expect(dispatch.upcoming).toHaveBeenCalledWith({ from: 0, to: 1 });
	});

	it("pushes each new log row and forwards power resume; unregister removes both", () => {
		const { dispatch, send, unregister } = register();
		for (const listener of dispatch.listeners) listener(event);
		expect(send).toHaveBeenCalledWith(channelOf(DispatchContract, "dispatchChanged"), { event });
		mocks.power.get("resume")?.();
		expect(dispatch.resume).toHaveBeenCalledTimes(1);
		unregister();
		expect(dispatch.listeners.size).toBe(0);
		expect(mocks.power.has("resume")).toBe(false);
	});
});
