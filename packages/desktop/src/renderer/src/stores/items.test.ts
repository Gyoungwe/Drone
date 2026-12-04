import type { ItemRecord, WaitRecord } from "@drone/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hookState: { cb: ((event: { reason: string }) => void) | null } = { cb: null };
const pi = {
	listItems: vi.fn(),
	listWaits: vi.fn(),
	answerItem: vi.fn(),
	onItemsChanged: vi.fn((cb: (event: { reason: string }) => void) => {
		hookState.cb = cb;
		return () => {
			hookState.cb = null;
		};
	}),
};

vi.mock("../api", () => ({ getPi: () => pi }));

import { armedWaitsByItem, groupItems, useItemsStore } from "./items";

function makeItem(overrides: Partial<ItemRecord>): ItemRecord {
	return {
		id: "item-1",
		projectId: "/work/demo",
		title: "DESeq2 阈值确认",
		doneMeans: "完成差异基因筛选并产出火山图",
		status: "needs_you",
		asks: [
			{
				id: "ask-1",
				question: "是否使用 |log2FC| >= 1 且 padj < 0.05？",
				options: ["采用默认阈值", "放宽到 padj < 0.1"],
				recommended: 0,
			},
		],
		comments: [],
		linkedSessions: [],
		linkedRuns: [],
		linkedHandoffs: [],
		linkedArtifacts: [],
		version: 1,
		createdAt: "2026-12-04T08:00:00Z",
		updatedAt: "2026-12-04T09:00:00Z",
		...overrides,
	};
}

function makeWait(overrides: Partial<WaitRecord>): WaitRecord {
	return {
		id: "wait-1",
		itemId: "item-2",
		botId: "analysis",
		eventTopic: "compute.job_finished",
		deadlineAt: "2026-12-04T18:00:00Z",
		prompt: "继续汇总结果",
		once: true,
		status: "armed",
		createdAt: "2026-12-04T08:00:00Z",
		...overrides,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	hookState.cb = null;
	useItemsStore.setState({
		items: [],
		waits: [],
		needsYouCount: 0,
		loading: false,
		loaded: false,
		error: null,
		answeringId: null,
	});
});

describe("stores/items", () => {
	it("groups items by needs_you / active / done and maps armed waits", () => {
		const items = [
			makeItem({ id: "i1", status: "needs_you", updatedAt: "2026-12-04T10:00:00Z" }),
			makeItem({
				id: "i2",
				status: "waiting",
				waitingOn: "等待 Slurm 作业",
				updatedAt: "2026-12-04T09:00:00Z",
			}),
			makeItem({ id: "i3", status: "in_progress", updatedAt: "2026-12-04T11:00:00Z" }),
			makeItem({ id: "i4", status: "done", updatedAt: "2026-12-04T08:00:00Z" }),
		];
		const grouped = groupItems(items);
		expect(grouped.needsYou.map((x) => x.id)).toEqual(["i1"]);
		expect(grouped.active.map((x) => x.id)).toEqual(["i3", "i2"]);
		expect(grouped.done.map((x) => x.id)).toEqual(["i4"]);

		const map = armedWaitsByItem([
			makeWait({ id: "w1", itemId: "i2", status: "armed" }),
			makeWait({ id: "w2", itemId: "i2", status: "fired" }),
		]);
		expect(map.i2?.map((w) => w.id)).toEqual(["w1"]);
	});

	it("loads items/waits, computes needsYouCount, answers item and reacts to onItemsChanged", async () => {
		const item = makeItem({ id: "i1", status: "needs_you" });
		pi.listItems.mockResolvedValue([item]);
		pi.listWaits.mockResolvedValue([makeWait({ itemId: "i2" })]);
		pi.answerItem.mockResolvedValue({ ...item, status: "in_progress" });

		await useItemsStore.getState().load();
		expect(useItemsStore.getState().needsYouCount).toBe(1);
		expect(useItemsStore.getState().waits).toHaveLength(1);

		pi.listItems.mockResolvedValue([{ ...item, status: "in_progress" }]);
		await useItemsStore.getState().answer("i1", "采用默认阈值");
		expect(pi.answerItem).toHaveBeenCalledWith("i1", "采用默认阈值");
		expect(useItemsStore.getState().needsYouCount).toBe(0);

		const off = useItemsStore.getState().subscribe();
		pi.listItems.mockClear();
		hookState.cb?.({ reason: "updated" });
		await vi.waitFor(() => expect(pi.listItems).toHaveBeenCalledTimes(1));
		off();
	});
});
