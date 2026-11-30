import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
}));

vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: (channel: string) => mocks.handlers.delete(channel),
	},
	BrowserWindow: { fromWebContents: (sender: unknown) => (mocks.windows.has(sender) ? {} : null) },
}));

import type { BackendServices } from "@drone/backend";
import { channelOf, type HandoffRecord, HandoffsContract } from "@drone/shared";
import { registerHandoffsIpc } from "./handoffs";

const record: HandoffRecord = {
	v: 1,
	handoffId: "run-1",
	runId: "run-1",
	taskId: null,
	fromBotId: "main",
	toBotId: "analysis",
	toBotName: "analysis",
	projectDir: null,
	task: "t",
	brief: { goal: "g", scope: "s", acceptance: "a", verification: "v", deliverables: "d" },
	createdAt: 1,
	updatedAt: 1,
	reminded: false,
	history: [],
	verdictChanged: false,
	everFlagged: false,
	gateRefs: [],
};

function service() {
	const listeners = new Set<(handoff: HandoffRecord) => void>();
	return {
		listeners,
		get: vi.fn(async () => record),
		list: vi.fn(async () => ({ handoffs: [record], total: 1, offset: 0 })),
		markHandled: vi.fn(async () => ({ ...record, handled: { at: 5, submittedAt: 4 } })),
		onChanged: vi.fn((listener: (handoff: HandoffRecord) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}),
	};
}

const call = (method: keyof typeof HandoffsContract.methods, event: unknown, ...args: unknown[]) => {
	const handler = mocks.handlers.get(channelOf(HandoffsContract, method));
	if (!handler) throw new Error(`missing ${method}`);
	return handler(event, ...args);
};

function mainFrameEvent() {
	const mainFrame = {};
	const sender = { mainFrame };
	mocks.windows.add(sender);
	return { sender, senderFrame: mainFrame };
}

describe("registerHandoffsIpc", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("binds get and list to the backend and validates arguments", async () => {
		const handoffs = service();
		registerHandoffsIpc({ bots: { handoffs } } as unknown as Pick<BackendServices, "bots">, vi.fn());
		const event = mainFrameEvent();
		await expect(call("get", event, "run-1")).resolves.toEqual(record);
		expect(handoffs.get).toHaveBeenCalledWith("run-1");
		await expect(call("list", event, { parentSessionId: "p1" })).resolves.toMatchObject({ total: 1 });
		expect(handoffs.list).toHaveBeenCalledWith({ parentSessionId: "p1" });
		await expect(call("get", event, "../etc")).resolves.toMatchObject({ code: "invalid_arguments" });
		expect(handoffs.get).toHaveBeenCalledTimes(1);
	});

	it("registers no gate-marking channel: the delivery gate marks references in the backend only", () => {
		registerHandoffsIpc(
			{ bots: { handoffs: service() } } as unknown as Pick<BackendServices, "bots">,
			vi.fn(),
		);
		expect([...mocks.handlers.keys()].sort()).toEqual([
			"handoffs:get",
			"handoffs:list",
			"handoffs:markHandled",
			"handoffs:resetSigningKey",
			"handoffs:signingStatus",
		]);
	});

	it("marks handled and resets the signing key only from the main window's main frame", async () => {
		const handoffs = service();
		const bots = {
			handoffs,
			signingStatus: vi.fn(async () => ({ state: "key-unreadable" })),
			resetSigningKey: vi.fn(async () => ({ state: "ok" })),
		};
		registerHandoffsIpc({ bots } as unknown as Pick<BackendServices, "bots">, vi.fn());
		const pluginFrame = { sender: mainFrameEvent().sender, senderFrame: {} };
		const stranger = { sender: { mainFrame: {} }, senderFrame: {} };
		for (const event of [pluginFrame, stranger]) {
			await expect(call("markHandled", event, "run-1")).rejects.toThrow(/main frame/);
			await expect(call("resetSigningKey", event, { confirm: true })).rejects.toThrow(/main frame/);
		}
		expect(handoffs.markHandled).not.toHaveBeenCalled();
		expect(bots.resetSigningKey).not.toHaveBeenCalled();
		const event = mainFrameEvent();
		await expect(call("signingStatus", stranger)).resolves.toEqual({ state: "key-unreadable" });
		await expect(call("markHandled", event, "run-1")).resolves.toMatchObject({ handled: { submittedAt: 4 } });
		await expect(call("resetSigningKey", event, {})).resolves.toMatchObject({ code: "invalid_arguments" });
		expect(bots.resetSigningKey).not.toHaveBeenCalled();
		await expect(call("resetSigningKey", event, { confirm: true })).resolves.toEqual({ state: "ok" });
	});

	it("forwards changes to the renderer and stops after unregistering", () => {
		const handoffs = service();
		const send = vi.fn();
		const dispose = registerHandoffsIpc(
			{ bots: { handoffs } } as unknown as Pick<BackendServices, "bots">,
			send,
		);
		for (const listener of handoffs.listeners) listener(record);
		expect(send).toHaveBeenCalledWith("handoffs:changed", { handoff: record });
		dispose();
		expect(handoffs.listeners.size).toBe(0);
		expect(mocks.handlers.has(channelOf(HandoffsContract, "get"))).toBe(false);
	});
});
