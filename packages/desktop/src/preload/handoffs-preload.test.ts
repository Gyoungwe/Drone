import type { PiApi } from "@drone/shared";
import { channelOf, HandoffsContract } from "@drone/shared";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	exposed: new Map<string, PiApi>(),
	invoke: vi.fn(async (..._args: unknown[]) => undefined),
	on: vi.fn<(channel: string, listener: (event: unknown, payload: unknown) => void) => void>(),
	removeListener: vi.fn(),
}));
vi.mock("electron", () => ({
	contextBridge: { exposeInMainWorld: (name: string, value: PiApi) => mocks.exposed.set(name, value) },
	ipcRenderer: {
		invoke: mocks.invoke,
		on: mocks.on,
		removeListener: mocks.removeListener,
		send: vi.fn(),
		sendSync: vi.fn(),
	},
	webUtils: { getPathForFile: () => "" },
}));

async function pi(): Promise<PiApi> {
	await import("./index");
	const api = mocks.exposed.get("pi");
	if (!api) throw new Error("Preload did not expose window.pi");
	return api;
}

it("exposes the handoffs contract on window.pi with one IPC channel per method", async () => {
	const api = await pi();
	const calls: Array<[keyof PiApi, keyof typeof HandoffsContract.methods, unknown]> = [
		["getHandoff", "get", "run-1"],
		["listHandoffs", "list", { botId: "analysis" }],
	];
	expect("markHandoffGateReference" in api).toBe(false);
	for (const [name, method, arg] of calls) {
		mocks.invoke.mockClear();
		await (api[name] as (value: unknown) => Promise<unknown>)(arg);
		expect(mocks.invoke).toHaveBeenCalledWith(channelOf(HandoffsContract, method), arg);
	}
});

it("subscribes to handoff changes and removes the listener", async () => {
	const api = await pi();
	const receive = vi.fn();
	const unsubscribe = api.onHandoffChanged(receive);
	const registration = mocks.on.mock.lastCall;
	if (!registration) throw new Error("Missing IPC listener");
	const [channel, listener] = registration;
	expect(channel).toBe("handoffs:changed");
	const payload = { handoff: { runId: "run-1" } };
	listener({}, payload);
	expect(receive).toHaveBeenCalledExactlyOnceWith(payload);
	unsubscribe();
	expect(mocks.removeListener).toHaveBeenLastCalledWith("handoffs:changed", listener);
});
