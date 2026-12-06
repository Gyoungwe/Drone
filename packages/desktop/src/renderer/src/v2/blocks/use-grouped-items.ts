import type { ItemRecord } from "@drone/shared";
import { useMemo } from "react";
import { groupItems, useItemsStore } from "../../stores/items";

/** 读取一条事项中当前未回答的提问（若全部已答则回退到最后一条）。 */
export function findOpenAsk(item: ItemRecord): ItemRecord["asks"][number] | undefined {
	return item.asks.find((ask) => !ask.answer) ?? item.asks.at(-1);
}

/** 桌面首页与移动端共用的研究事项分组选择器。 */
export function useGroupedItems() {
	const items = useItemsStore((s) => s.items);
	const grouped = useMemo(() => groupItems(items), [items]);
	return { items, grouped };
}
