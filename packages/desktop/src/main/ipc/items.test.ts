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

describe("registerItemsIpc", () => {
	beforeEach(() => {
		handlers.clear();
	});

	it("exposes listItems/getItem/listWaits, enforces mainFrame on answerItem, and forwards changed events", async () => {
		const listeners = new Set<(ev: ItemsChangedEvent) => void>();
		const sampleItem: ItemRecord = {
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
		const sampleWait: WaitRecord = {
			id: "wait-1",
			botId: "analysis",
			prompt: "Check job",
			once: true,
			status: "armed",
			createdAt: "2026-12-04T00:00:00Z",
		};
		const sent: Array<{ channel: string; payload: unknown }> = [];
		const dispose = registerItemsIpc(
			{
				items: {
					listItems: async () => [sampleItem],
					getItem: async (id) => (id === "item-1" ? sampleItem : null),
					answerItem: async (id, answer) => ({
						...sampleItem,
						id,
						status: "in_progress",
						description: answer,
					}),
					listWaits: async () => [sampleWait],
					onChanged: (fn) => {
						listeners.add(fn);
						return () => listeners.delete(fn);
					},
				},
			},
			(channel, payload) => sent.push({ channel, payload }),
		);

		const mainEvent = { sender: Object.assign(mainWindow, { mainFrame }), senderFrame: mainFrame };
		const foreignEvent = { sender: { mainFrame }, senderFrame: { id: 999 } };

		const listFn = handlers.get(channelOf(ItemsContract, "listItems"));
		expect(listFn).toBeDefined();
		expect(await listFn?.(foreignEvent, {})).toEqual([sampleItem]);

		const answerFn = handlers.get(channelOf(ItemsContract, "answerItem"));
		expect(answerFn).toBeDefined();
		await expect(answerFn?.(foreignEvent, "item-1", "yes")).rejects.toThrow(/main frame/);
		expect(await answerFn?.(mainEvent, "item-1", "yes")).toMatchObject({
			id: "item-1",
			status: "in_progress",
		});

		for (const fn of listeners) fn({ reason: "answered", itemId: "item-1" });
		expect(sent).toEqual([
			{ channel: channelOf(ItemsContract, "changed"), payload: { reason: "answered", itemId: "item-1" } },
		]);

		dispose();
	});
});
