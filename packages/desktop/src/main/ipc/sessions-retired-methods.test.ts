import { describe, expect, it, vi } from "vitest";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
		removeHandler: (channel: string) => handlers.delete(channel),
	},
}));

import { SessionsContract } from "@drone/shared";
import { exposeContract } from "../../preload/expose-contract";
import { registerSessionsIpc } from "./sessions";

// T651：智能体模式退役；旧的模式切换方法不再是 Host API 的一部分。
const RETIRED = "setAgentMode";

describe("retired session host methods", () => {
	it("are absent from the contract, the main handlers and the renderer client", async () => {
		expect(Object.keys(SessionsContract.methods)).not.toContain(RETIRED);
		const backend = Object.fromEntries(
			Object.keys(SessionsContract.methods).map((method) => [method, vi.fn(async () => undefined)]),
		);
		registerSessionsIpc(backend as never);
		expect([...handlers.keys()].some((channel) => channel.endsWith(`:${RETIRED}`))).toBe(false);

		const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
			const handler = handlers.get(channel);
			if (!handler) throw new Error(`No handler registered for '${channel}'`);
			return handler({}, ...args);
		});
		const api = exposeContract(SessionsContract, { ipc: { invoke, on: vi.fn(), removeListener: vi.fn() } });
		const retired = (api as Record<string, unknown>)[RETIRED];
		expect(retired).toBeUndefined();
		await expect(invoke(`sessions:${RETIRED}`, "s1", "single")).rejects.toThrow(/No handler registered/);
	});
});
