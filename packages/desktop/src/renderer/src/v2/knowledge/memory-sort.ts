import type { MemoryEntryView } from "@drone/shared";
import { create } from "zustand";

/**
 * 记忆列表排序（T805c）：
 * - groups：按类型分组，组按条数从多到少，组内按更新时间从新到旧；
 * - recent：不分组，按时间最新优先，同时间按来源条数多的在前；
 * - sources：不分组，按来源条数多的在前，同条数按时间最新优先。
 * 选择存本机 `localStorage["drone.v2.memory.sort"]`。
 */
export type MemorySortMode = "groups" | "recent" | "sources";

export const MEMORY_SORT_MODES: readonly MemorySortMode[] = ["groups", "recent", "sources"];
export const MEMORY_SORT_KEY = "drone.v2.memory.sort";

export interface MemoryGroup {
	/** 分组键（类型名）；不分组时为空串 */
	key: string;
	items: MemoryEntryView[];
}

export const memoryTime = (entry: MemoryEntryView): number => entry.updatedAt ?? entry.createdAt ?? 0;
export const memorySourceCount = (entry: MemoryEntryView): number => entry.sources?.length ?? 0;

export function sortByRecent(items: readonly MemoryEntryView[]): MemoryEntryView[] {
	return items.toSorted(
		(a, b) => memoryTime(b) - memoryTime(a) || memorySourceCount(b) - memorySourceCount(a),
	);
}

export function sortBySources(items: readonly MemoryEntryView[]): MemoryEntryView[] {
	return items.toSorted(
		(a, b) => memorySourceCount(b) - memorySourceCount(a) || memoryTime(b) - memoryTime(a),
	);
}

/** 按类型分组：组按条数降序（同条数按组内最新时间），组内按时间最新优先。 */
export function groupByType(items: readonly MemoryEntryView[]): MemoryGroup[] {
	const groups = new Map<string, MemoryEntryView[]>();
	for (const entry of items) {
		const key = entry.type || "note";
		groups.set(key, [...(groups.get(key) ?? []), entry]);
	}
	return [...groups.entries()]
		.map(([key, list]) => ({ key, items: sortByRecent(list) }))
		.sort(
			(a, b) =>
				b.items.length - a.items.length ||
				memoryTime(b.items[0] as MemoryEntryView) - memoryTime(a.items[0] as MemoryEntryView) ||
				a.key.localeCompare(b.key),
		);
}

export function sortMemory(items: readonly MemoryEntryView[], mode: MemorySortMode): MemoryGroup[] {
	if (mode === "groups") return groupByType(items);
	return [{ key: "", items: mode === "recent" ? sortByRecent(items) : sortBySources(items) }];
}

function isMode(value: unknown): value is MemorySortMode {
	return typeof value === "string" && (MEMORY_SORT_MODES as readonly string[]).includes(value);
}

export function readMemorySort(): MemorySortMode {
	try {
		const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(MEMORY_SORT_KEY);
		return isMode(raw) ? raw : "groups";
	} catch {
		// 存储不可用：用默认排序
		return "groups";
	}
}

function writeMemorySort(mode: MemorySortMode): void {
	try {
		if (typeof localStorage !== "undefined") localStorage.setItem(MEMORY_SORT_KEY, mode);
	} catch {
		// 存储不可用：本次会话内仍生效
	}
}

export const useMemorySort = create<{ mode: MemorySortMode; setMode: (mode: MemorySortMode) => void }>(
	(set) => ({
		mode: readMemorySort(),
		setMode: (mode) => {
			writeMemorySort(mode);
			set({ mode });
		},
	}),
);
