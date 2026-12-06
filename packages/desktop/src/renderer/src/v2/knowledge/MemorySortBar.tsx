import type { MemoryEntryView } from "@drone/shared";
import type { ReactNode } from "react";
import { type MessageKey, useT } from "../../i18n";
import { Select } from "../primitives";
import { MEMORY_SORT_MODES, type MemorySortMode, sortMemory, useMemorySort } from "./memory-sort";

/** 记忆排序切换：使用 Select 原语避免与顶层页签、视图分段叠放。 */
export function MemorySortBar() {
	const t = useT();
	const mode = useMemorySort((s) => s.mode);
	const setMode = useMemorySort((s) => s.setMode);
	return (
		<div className="v2-kn-memory-sort" data-testid="v2-kn-memory-sort">
			<Select
				size="sm"
				label={t("memoryPage.v2.memory.sort.label")}
				value={mode}
				options={MEMORY_SORT_MODES.map((value) => ({
					value,
					label: t(`memoryPage.v2.memory.sort.${value}`),
				}))}
				onChange={(next) => setMode(next as MemorySortMode)}
			/>
		</div>
	);
}

const KNOWN_TYPES = new Set([
	"user",
	"feedback",
	"project",
	"reference",
	"prompt",
	"change",
	"command",
	"error",
	"summary",
	"note",
]);

/** 记忆类型名（user / feedback / …）；不认识的类型原样显示。 */
export function useMemoryTypeLabel(): (type: string) => string {
	const t = useT();
	return (type) => (KNOWN_TYPES.has(type) ? t(`memoryPage.v2.memory.typeLabel.${type}` as MessageKey) : type);
}

/**
 * 按当前排序模式渲染一层记忆：分组模式带组头与每组条数徽标，平铺模式直接列出。
 * 每行由调用方渲染，以便知识页与 Bot 右栏共用排序。
 */
export function SortedMemoryList({
	items,
	renderItem,
	className = "v2-kn-list",
}: {
	items: readonly MemoryEntryView[];
	renderItem: (entry: MemoryEntryView) => ReactNode;
	className?: string;
}) {
	const t = useT();
	const mode = useMemorySort((s) => s.mode);
	const typeLabel = useMemoryTypeLabel();
	const groups = sortMemory(items, mode);
	if (mode !== "groups") return <div className={className}>{groups[0]?.items.map(renderItem)}</div>;
	return (
		<div className="v2-kn-memory-groups" data-testid="v2-kn-memory-groups">
			{groups.map((group) => (
				<details key={group.key} className="v2-kn-memory-group v2-kn-mem-group" data-group={group.key} open>
					<summary
						className="v2-kn-memory-group-head v2-kn-mem-group-sum"
						data-testid="v2-kn-memory-group-head"
					>
						<span>{typeLabel(group.key)}</span>
						<span className="v2-kn-memory-group-count">
							{t("memoryPage.v2.memory.sort.groupCount", { count: group.items.length })}
						</span>
					</summary>
					<div className={className}>{group.items.map(renderItem)}</div>
				</details>
			))}
		</div>
	);
}
