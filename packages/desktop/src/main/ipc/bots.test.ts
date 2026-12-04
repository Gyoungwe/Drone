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
import { BotsContract, channelOf } from "@drone/shared";
import { registerBotsIpc } from "./bots";

const summary = {
	id: "literature",
	name: "literature",
	description: "",
	source: "builtin" as const,
	approval: "builtin" as const,
	confirmedBefore: false,
	state: "ready" as const,
	issues: [],
	tools: ["read"],
	enabled: true,
	memoryAccess: { global: "readwrite", project: "readwrite" },
	permission: "ask",
	schedule: [],
	playbooks: [],
	working: false,
	main: false,
	overridesBuiltin: false,
};

function service() {
	return {
		list: vi.fn(async () => [summary]),
		get: vi.fn(async () => ({ ...summary, prompt: "p" })),
		save: vi.fn(async () => ({ ...summary, source: "user" as const, prompt: "p" })),
		copyBuiltin: vi.fn(async () => ({ ...summary, source: "user" as const, prompt: "p" })),
		remove: vi.fn(async () => true),
		approve: vi.fn(async () => summary),
		runs: vi.fn(async () => ({ runs: [], total: 0, offset: 0 })),
		createFromProposal: vi.fn(async () => ({ ...summary, source: "user" as const, prompt: "p" })),
	};
}

const call = (method: keyof typeof BotsContract.methods, event: unknown, ...args: unknown[]) => {
	const handler = mocks.handlers.get(channelOf(BotsContract, method));
	if (!handler) throw new Error(`missing ${method}`);
	return handler(event, ...args);
};

function mainFrameEvent() {
	const mainFrame = {};
	const sender = { mainFrame };
	mocks.windows.add(sender);
	return { sender, senderFrame: mainFrame };
}

describe("registerBotsIpc", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("binds every bots contract method to the backend service", async () => {
		const bots = service();
		registerBotsIpc({ bots } as unknown as Pick<BackendServices, "bots">);
		expect([...mocks.handlers.keys()].sort()).toEqual(
			Object.keys(BotsContract.methods)
				.map((method) => channelOf(BotsContract, method))
				.sort(),
		);
		const event = mainFrameEvent();
		await expect(call("list", event, {})).resolves.toEqual([summary]);
		await call("get", event, { id: "literature" });
		await call("save", event, { name: "x", description: "", prompt: "", tools: [] });
		await call("copyBuiltin", event, "literature");
		await call("remove", event, "bot-1");
		await call("approve", event, { id: "bot-1", digest: "a".repeat(64) });
		await call("runs", event, { botId: "literature" });
		await call("createFromProposal", event, {
			draft: {
				id: "bot-p1",
				name: "Helper",
				description: "",
				tools: ["read"],
				skills: [],
				extensions: [],
				memoryAccess: { project: "read", global: "off" },
				permission: "ask",
				calls: [],
				body: "Help",
			},
			overwrite: false,
		});
		for (const method of Object.keys(bots) as Array<keyof typeof bots>)
			expect(bots[method]).toHaveBeenCalledTimes(1);
	});
});

describe("registerBotsIpc main-frame protection", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("rejects confirmation, edits, and createFromProposal from non-main frames", async () => {
		const bots = service();
		registerBotsIpc({ bots } as unknown as Pick<BackendServices, "bots">);
		const event = mainFrameEvent();
		const pluginFrame = { sender: event.sender, senderFrame: {} };
		const draft = {
			id: "bot-p1",
			name: "Helper",
			description: "",
			tools: ["read"],
			skills: [],
			extensions: [],
			memoryAccess: { project: "read", global: "off" },
			permission: "ask",
			calls: [],
			body: "Help",
		};
		await expect(call("approve", pluginFrame, { id: "bot-1", digest: "a".repeat(64) })).rejects.toThrow(
			/main frame/,
		);
		await expect(
			call("save", { sender: {} }, { name: "x", description: "", prompt: "", tools: [] }),
		).rejects.toThrow(/main frame/);
		await expect(call("createFromProposal", pluginFrame, { draft })).rejects.toThrow(/main frame/);
		expect(bots.approve).not.toHaveBeenCalled();
		expect(bots.save).not.toHaveBeenCalled();
		expect(bots.createFromProposal).not.toHaveBeenCalled();
		await expect(call("list", pluginFrame, {})).resolves.toEqual([summary]);
	});
});
