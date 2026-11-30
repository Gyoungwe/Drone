import type { PiApi } from "@drone/shared";
import { BotsContract, channelOf } from "@drone/shared";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	exposed: new Map<string, PiApi>(),
	invoke: vi.fn(async (..._args: unknown[]) => undefined),
}));
vi.mock("electron", () => ({
	contextBridge: { exposeInMainWorld: (name: string, value: PiApi) => mocks.exposed.set(name, value) },
	ipcRenderer: {
		invoke: mocks.invoke,
		on: vi.fn(),
		removeListener: vi.fn(),
		send: vi.fn(),
		sendSync: vi.fn(),
	},
	webUtils: { getPathForFile: () => "" },
}));

it("exposes the bots contract on window.pi with one IPC channel per method", async () => {
	await import("./index");
	const pi = mocks.exposed.get("pi");
	if (!pi) throw new Error("Preload did not expose window.pi");
	const calls: Array<[keyof PiApi, keyof typeof BotsContract.methods, unknown]> = [
		["listBots", "list", { cwd: "/p" }],
		["getBot", "get", { id: "literature" }],
		["saveBot", "save", { name: "x", description: "", prompt: "", tools: [] }],
		["copyBuiltinBot", "copyBuiltin", "literature"],
		["deleteBot", "remove", "bot-1"],
		["approveBot", "approve", { id: "bot-1", digest: "a".repeat(64) }],
		["listBotRuns", "runs", { botId: "literature" }],
	];
	for (const [api, method, arg] of calls) {
		mocks.invoke.mockClear();
		await (pi[api] as (value: unknown) => Promise<unknown>)(arg);
		expect(mocks.invoke).toHaveBeenCalledWith(channelOf(BotsContract, method), arg);
	}
});
