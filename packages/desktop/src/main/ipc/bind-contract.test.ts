import { defineDomain, QuotaContract } from "@drone/shared";
import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	removeHandler: vi.fn((channel: string) => mocks.handlers.delete(channel)),
}));

vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: mocks.removeHandler,
	},
	ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
	contextBridge: { exposeInMainWorld: vi.fn() },
}));

import { bindContract } from "./bind-contract";

const Contract = defineDomain("test", {
	methods: {
		echo: { args: Type.Tuple([Type.String({ minLength: 1 })]), result: Type.String() },
		bad: { args: Type.Tuple([]), result: Type.String() },
	},
	events: { changed: Type.Number() },
});

describe("bindContract", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.removeHandler.mockClear();
	});

	it("validates arguments before invoking the implementation", async () => {
		const echo = vi.fn((value: string) => value.toUpperCase());
		const unbind = bindContract(Contract, { echo, bad: () => "ok" });
		const handler = mocks.handlers.get("test:echo")!;

		expect(await handler({}, "hello")).toBe("HELLO");
		echo.mockClear();
		const invalid = await handler({}, "");
		expect(invalid).toMatchObject({ code: "invalid_arguments", severity: "error" });
		expect(echo).not.toHaveBeenCalled();
		expect(JSON.stringify(invalid)).not.toContain('""');

		unbind();
		expect(mocks.removeHandler).toHaveBeenCalledWith("test:echo");
		expect(mocks.removeHandler).toHaveBeenCalledWith("test:bad");
	});

	it("checks result schemas in development mode", async () => {
		bindContract(
			Contract,
			{ echo: () => "ok", bad: (() => 42) as unknown as () => string },
			{ validateResult: true },
		);
		const invalid = await mocks.handlers.get("test:bad")!({});
		expect(invalid).toMatchObject({ code: "invalid_result", severity: "error" });
	});
});

it("uses an independent caller context for overlapping requests", async () => {
	let release!: () => void;
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	bindContract(Contract, (event) => ({
		echo: async (value) => {
			await waiting;
			return `${event.sender.id}:${value}`;
		},
		bad: () => "ok",
	}));
	const handler = mocks.handlers.get("test:echo")!;
	const a = handler({ sender: { id: 1 } }, "a");
	const b = handler({ sender: { id: 2 } }, "b");
	release();
	expect(await Promise.all([a, b])).toEqual(["1:a", "2:b"]);
});

it("binds QuotaContract and accepts 0 args, undefined, and { force: true }", async () => {
	const snapshot = { providers: [] };
	const getSubscriptionQuota = vi.fn(async () => snapshot);
	bindContract(QuotaContract, { getSubscriptionQuota }, { validateResult: true });
	const handler = mocks.handlers.get("quota:getSubscriptionQuota");
	expect(handler).toBeDefined();
	if (!handler) return;

	expect(await handler({})).toEqual(snapshot);
	expect(await handler({}, undefined)).toEqual(snapshot);
	expect(await handler({}, { force: true })).toEqual(snapshot);
	expect(getSubscriptionQuota).toHaveBeenCalledTimes(3);
	expect(getSubscriptionQuota).toHaveBeenNthCalledWith(3, { force: true });

	const invalid = await handler({}, { force: "yes" });
	expect(invalid).toMatchObject({ code: "invalid_arguments", severity: "error" });
	expect(getSubscriptionQuota).toHaveBeenCalledTimes(3);
});
