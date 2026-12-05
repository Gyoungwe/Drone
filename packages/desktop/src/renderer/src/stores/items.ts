import type { ItemFilter, ItemRecord, WaitRecord } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";

export interface GroupedItems {
	needsYou: ItemRecord[];
	active: ItemRecord[];
	done: ItemRecord[];
}

/** 按「等你定 / 进行中与等待中 / 已完成」分组，组内按更新时间新到旧排序。 */
export function groupItems(items: readonly ItemRecord[]): GroupedItems {
	const sorted = items.toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
	const needsYou: ItemRecord[] = [];
	const active: ItemRecord[] = [];
	const done: ItemRecord[] = [];
	for (const item of sorted) {
		if (item.status === "needs_you") needsYou.push(item);
		else if (item.status === "in_progress" || item.status === "waiting") active.push(item);
		else done.push(item);
	}
	return { needsYou, active, done };
}

/** 将处于 armed 状态的 waits 按 itemId 聚合，供等待中/进行中事项展示触发条件与截止时间。 */
export function armedWaitsByItem(waits: readonly WaitRecord[]): Record<string, WaitRecord[]> {
	const map: Record<string, WaitRecord[]> = {};
	for (const wait of waits) {
		if (wait.status !== "armed" || !wait.itemId) continue;
		const list = map[wait.itemId] ?? [];
		list.push(wait);
		map[wait.itemId] = list;
	}
	return map;
}

const PANEL_COLLAPSED_KEY = "drone.v2.homeItemsPanelCollapsed";

function readPanelCollapsed(): boolean {
	try {
		return sessionStorage.getItem(PANEL_COLLAPSED_KEY) === "1";
	} catch {
		return false;
	}
}

function writePanelCollapsed(collapsed: boolean): void {
	try {
		if (collapsed) sessionStorage.setItem(PANEL_COLLAPSED_KEY, "1");
		else sessionStorage.removeItem(PANEL_COLLAPSED_KEY);
	} catch {
		/* ignore storage unavailable */
	}
}

interface ItemsStoreState {
	items: ItemRecord[];
	waits: WaitRecord[];
	needsYouCount: number;
	loading: boolean;
	loaded: boolean;
	error: string | null;
	answeringId: string | null;
	closingId: string | null;
	panelCollapsed: boolean;
	load: (filter?: ItemFilter) => Promise<void>;
	answer: (itemId: string, choiceOrText: string) => Promise<ItemRecord | null>;
	closeItem: (itemId: string) => Promise<ItemRecord | null>;
	setPanelCollapsed: (collapsed: boolean) => void;
	subscribe: () => () => void;
}

async function fetchItemsSnapshot(
	filter?: ItemFilter,
): Promise<{ items: ItemRecord[]; waits: WaitRecord[] }> {
	const pi = getPi();
	if (typeof pi?.listItems !== "function") return { items: [], waits: [] };
	const [items, waits] = await Promise.all([
		pi.listItems(filter ?? {}),
		typeof pi.listWaits === "function"
			? pi.listWaits({ status: "armed" }).catch(() => [] as WaitRecord[])
			: Promise.resolve([] as WaitRecord[]),
	]);
	return { items, waits };
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export const useItemsStore = create<ItemsStoreState>((set, get) => ({
	items: [],
	waits: [],
	needsYouCount: 0,
	loading: false,
	loaded: false,
	error: null,
	answeringId: null,
	closingId: null,
	panelCollapsed: readPanelCollapsed(),

	load: async (filter) => {
		set({ loading: true, error: null });
		try {
			const { items, waits } = await fetchItemsSnapshot(filter);
			const needsYouCount = items.filter((item) => item.status === "needs_you").length;
			set({ items, waits, needsYouCount, loading: false, loaded: true, error: null });
		} catch (error) {
			set({ loading: false, loaded: true, error: toErrorMessage(error) });
		}
	},

	answer: async (itemId, choiceOrText) => {
		const trimmed = choiceOrText.trim();
		if (!trimmed || get().answeringId === itemId) return null;
		set({ answeringId: itemId, error: null });
		try {
			const updated = await getPi().answerItem(itemId, trimmed);
			await get().load();
			set({ answeringId: null });
			return updated;
		} catch (error) {
			set({ answeringId: null, error: toErrorMessage(error) });
			throw error;
		}
	},

	closeItem: async (itemId) => {
		const trimmed = itemId.trim();
		if (!trimmed || get().closingId === trimmed) return null;
		set({ closingId: trimmed, error: null });
		try {
			const pi = getPi();
			if (typeof pi?.closeItem !== "function") {
				set({ closingId: null });
				return null;
			}
			const updated = await pi.closeItem(trimmed);
			await get().load();
			set({ closingId: null });
			return updated;
		} catch (error) {
			set({ closingId: null, error: toErrorMessage(error) });
			throw error;
		}
	},

	setPanelCollapsed: (collapsed) => {
		writePanelCollapsed(collapsed);
		set({ panelCollapsed: collapsed });
	},

	subscribe: () => {
		try {
			const pi = getPi();
			if (typeof pi?.onItemsChanged !== "function") return () => undefined;
			return pi.onItemsChanged(() => {
				void get().load();
			});
		} catch {
			return () => undefined;
		}
	},
}));
