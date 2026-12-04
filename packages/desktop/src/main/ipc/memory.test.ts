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
import { channelOf, MEMORY_USER_MUTATIONS, MemoryContract } from "@drone/shared";
import { registerMemoryIpc } from "./memory";

const ref = { layer: "project" as const, kind: "file" as const, file: "feedback_x.md" };

function service() {
	return {
		entries: vi.fn(() => ({ projectAvailable: true, project: [], global: [] })),
		create: vi.fn(() => ({ ref })),
		edit: vi.fn(() => ({})),
		delete: vi.fn(() => ({ removed: true })),
		undo: vi.fn(() => ({})),
		clearProject: vi.fn(() => ({ cleared: 0 })),
		setEnabled: vi.fn(() => ({ enabled: false })),
		clear: vi.fn(() => ({})),
		remove: vi.fn(() => ({ removed: true })),
		promote: vi.fn(() => ({ promoted: true })),
	};
}

const call = (method: keyof typeof MemoryContract.methods, event: unknown, ...args: unknown[]) => {
	const handler = mocks.handlers.get(channelOf(MemoryContract, method));
	if (!handler) throw new Error(`missing ${method}`);
	return handler(event, ...args);
};

function mainFrameEvent() {
	const mainFrame = {};
	const sender = { mainFrame };
	mocks.windows.add(sender);
	return { sender, senderFrame: mainFrame };
}

const mutations: Array<[(typeof MEMORY_USER_MUTATIONS)[number], unknown[]]> = [
	["create", ["/p", { layer: "project", kind: "note", title: "t", body: "b", claim: "fact" }]],
	["edit", ["/p", ref, { body: "x" }]],
	["delete", ["/p", ref]],
	["undo", ["/p", { kind: "observation", revisionId: 1 }]],
	["clearProject", ["/p", { confirm: true }]],
];

describe("registerMemoryIpc", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("accepts memory-page changes only from the application main frame; reads stay open", async () => {
		const memory = service();
		registerMemoryIpc({ memory } as unknown as Pick<BackendServices, "memory">);
		expect(mutations.map(([method]) => method).sort()).toEqual([...MEMORY_USER_MUTATIONS].sort());
		const event = mainFrameEvent();
		const pluginFrame = { sender: event.sender, senderFrame: {} };
		for (const [method, args] of mutations) {
			await expect(call(method, pluginFrame, ...args)).rejects.toThrow(/main frame/);
			await expect(call(method, { sender: {} }, ...args)).rejects.toThrow(/main frame/);
			expect(memory[method]).not.toHaveBeenCalled();
			await call(method, event, ...args);
			expect(memory[method]).toHaveBeenCalledTimes(1);
		}
		await expect(call("entries", pluginFrame, "/p")).resolves.toEqual({
			projectAvailable: true,
			project: [],
			global: [],
		});
		const obsMutations: Array<["setEnabled" | "clear" | "remove" | "promote", unknown[]]> = [
			["setEnabled", ["/p", false]],
			["clear", ["/p"]],
			["remove", ["/p", 1]],
			["promote", ["/p", 1]],
		];
		for (const [method, args] of obsMutations) {
			await expect(call(method, pluginFrame, ...args)).rejects.toThrow(/main frame/);
			await expect(call(method, { sender: event.sender, senderFrame: null }, ...args)).rejects.toThrow(
				/main frame/,
			);
			expect(memory[method]).not.toHaveBeenCalled();
			await call(method, event, ...args);
			expect(memory[method]).toHaveBeenCalledTimes(1);
		}
	});

	it("rejects clearing without the explicit confirm flag before reaching the backend", async () => {
		const memory = service();
		registerMemoryIpc({ memory } as unknown as Pick<BackendServices, "memory">);
		const event = mainFrameEvent();
		await expect(call("clearProject", event, "/p", {})).resolves.toMatchObject({ code: "invalid_arguments" });
		await expect(call("clearProject", event, "/p", { confirm: false })).resolves.toMatchObject({
			code: "invalid_arguments",
		});
		expect(memory.clearProject).not.toHaveBeenCalled();
	});
});

const FILE_ENTRY = {
	ref,
	layer: "project",
	kind: "file",
	title: "t",
	description: "d",
	body: "b",
	type: "feedback",
	author: "user",
	authorKind: "user",
	claim: "fact",
	legacy: false,
	reviewAs: "fact",
	externallyModified: false,
	userEdited: false,
	createdAt: 1,
	updatedAt: 2,
};
describe("registerMemoryIpc results (T669)", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("passes delete revisions, file times and file undo targets through validation", async () => {
		const memory = {
			...service(),
			delete: vi.fn(() => ({ removed: true, revisionId: 7 })),
			entries: vi.fn(() => ({ projectAvailable: true, project: [FILE_ENTRY], global: [] })),
		};
		registerMemoryIpc({ memory } as unknown as Pick<BackendServices, "memory">);
		const event = mainFrameEvent();
		await expect(call("delete", event, "/p", ref)).resolves.toEqual({ removed: true, revisionId: 7 });
		await expect(call("entries", event, "/p")).resolves.toMatchObject({ project: [FILE_ENTRY] });
		await expect(
			call("undo", event, "/p", { kind: "file", layer: "project", revisionId: 7 }),
		).resolves.toEqual({});
		memory.delete.mockReturnValue({ removed: true, revisionId: 0 });
		await expect(call("delete", event, "/p", ref)).resolves.toMatchObject({ code: "invalid_result" });
	});
});
