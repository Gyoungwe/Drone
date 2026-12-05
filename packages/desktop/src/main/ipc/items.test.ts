import type { ItemRecord, ItemsChangedEvent, WaitRecord } from "@drone/shared";
import { channelOf, ItemsContract } from "@drone/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const mainFrame = { id: 1 };
const mainWindow = { id: 1 };

vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
			handlers.set(channel, fn);
		},
		removeHandler: (channel: string) => {
			handlers.delete(channel);
		},
	},
	BrowserWindow: {
		fromWebContents: (wc: unknown) => (wc === mainWindow ? mainWindow : null),
	},
}));

const { registerItemsIpc } = await import("./items");

const SAMPLE_ITEM: ItemRecord = {
	id: "item-1",
	projectId: "proj-1",
	title: "Check results",
	doneMeans: "User confirms",
	status: "needs_you",
	asks: [{ id: "ask-1", question: "Proceed?" }],
	comments: [],
	linkedSessions: [],
	linkedRuns: [],
	linkedHandoffs: [],
	linkedArtifacts: [],
	version: 1,
	createdAt: "2026-12-04T00:00:00Z",
	updatedAt: "2026-12-04T00:00:00Z",
};

const SAMPLE_WAIT: WaitRecord = {
	id: "wait-1",
	botId: "analysis",
	prompt: "Check job",
	once: true,
	status: "armed",
	createdAt: "2026-12-04T00:00:00Z",
};

const mainEvent = { sender: Object.assign(mainWindow, { mainFrame }), senderFrame: mainFrame };
const foreignEvent = { sender: { mainFrame }, senderFrame: { id: 999 } };

function setupItemsIpc() {
	const listeners = new Set<(ev: ItemsChangedEvent) => void>();
	const sent: Array<{ channel: string; payload: unknown }> = [];
	const dispose = registerItemsIpc(
		{
			items: {
				listItems: async () => [SAMPLE_ITEM],
				getItem: async (id) => (id === "item-1" ? SAMPLE_ITEM : null),
				answerItem: async (id, answer) => ({
					...SAMPLE_ITEM,
					id,
					status: "in_progress",
					description: answer,
				}),
				closeItem: async (id) => (id === "item-1" ? { ...SAMPLE_ITEM, id, status: "cancelled" } : null),
				listWaits: async () => [SAMPLE_WAIT],
				cancelWait: async (waitId) => (waitId === "wait-1" ? { ...SAMPLE_WAIT, status: "cancelled" } : null),
				triggerWaitNow: async (waitId) =>
					waitId === "wait-1" ? { ...SAMPLE_WAIT, status: "fired", firedReason: "manual-trigger" } : null,
				updateWait: async (input) =>
					input.id === "wait-1" ? { ...SAMPLE_WAIT, deadlineAt: input.deadlineAt } : null,
				onChanged: (fn) => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
			},
		},
		(channel, payload) => sent.push({ channel, payload }),
	);
	return { listeners, sent, dispose };
}

describe("registerItemsIpc", () => {
	beforeEach(() => {
		handlers.clear();
	});

	it("exposes listItems/getItem/listWaits and forwards changed events", async () => {
		const { listeners, sent, dispose } = setupItemsIpc();

		const listFn = handlers.get(channelOf(ItemsContract, "listItems"));
		expect(listFn).toBeDefined();
		expect(await listFn?.(foreignEvent, {})).toEqual([SAMPLE_ITEM]);

		for (const fn of listeners) fn({ reason: "answered", itemId: "item-1" });
		expect(sent).toEqual([
			{ channel: channelOf(ItemsContract, "changed"), payload: { reason: "answered", itemId: "item-1" } },
		]);

		dispose();
	});

	it("enforces mainFrame on answerItem and cancelWait", async () => {
		const { dispose } = setupItemsIpc();

		const answerFn = handlers.get(channelOf(ItemsContract, "answerItem"));
		expect(answerFn).toBeDefined();
		await expect(answerFn?.(foreignEvent, "item-1", "yes")).rejects.toThrow(/main frame/);
		expect(await answerFn?.(mainEvent, "item-1", "yes")).toMatchObject({
			id: "item-1",
			status: "in_progress",
		});

		const closeFn = handlers.get(channelOf(ItemsContract, "closeItem"));
		expect(closeFn).toBeDefined();
		await expect(closeFn?.(foreignEvent, "item-1")).rejects.toThrow(/main frame/);
		expect(await closeFn?.(mainEvent, "item-1\n/bad")).toMatchObject({
			code: "invalid_arguments",
		});
		expect(await closeFn?.(mainEvent, "item-1")).toMatchObject({
			id: "item-1",
			status: "cancelled",
		});

		const cancelWaitFn = handlers.get(channelOf(ItemsContract, "cancelWait"));
		expect(cancelWaitFn).toBeDefined();
		await expect(cancelWaitFn?.(foreignEvent, "wait-1")).rejects.toThrow(/main frame/);
		expect(await cancelWaitFn?.(mainEvent, "wait-1\n/bot run evil")).toMatchObject({
			code: "invalid_arguments",
		});
		expect(await cancelWaitFn?.(mainEvent, "wait-1")).toMatchObject({
			id: "wait-1",
			status: "cancelled",
		});

		const triggerFn = handlers.get(channelOf(ItemsContract, "triggerWaitNow"));
		expect(triggerFn).toBeDefined();
		await expect(triggerFn?.(foreignEvent, "wait-1")).rejects.toThrow(/main frame/);
		expect(await triggerFn?.(mainEvent, "wait-1")).toMatchObject({
			id: "wait-1",
			status: "fired",
		});

		const updateFn = handlers.get(channelOf(ItemsContract, "updateWait"));
		expect(updateFn).toBeDefined();
		await expect(
			updateFn?.(foreignEvent, { id: "wait-1", deadlineAt: "2026-12-07T01:00:00.000Z" }),
		).rejects.toThrow(/main frame/);
		expect(
			await updateFn?.(mainEvent, { id: "wait-1", deadlineAt: "2026-12-07T01:00:00.000Z" }),
		).toMatchObject({
			id: "wait-1",
			deadlineAt: "2026-12-07T01:00:00.000Z",
		});

		dispose();
	});
});
