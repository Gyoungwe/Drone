import type { VaultCategoriesResultView } from "@drone/shared";
import { type ReactNode, useMemo } from "react";
import { useT } from "../../i18n";
import { CountBadge, FilterPillGroup, MetaTag, StatusChip, V2Button } from "../primitives";
import { TrashButton } from "./KnParts";
import {
	BUILTIN_WIKI_CATEGORY_SET,
	buildWikiFilterOrder,
	classifyWikiNode,
	indexVaultCategories,
	KNOWLEDGE_CATEGORIES,
	resolveCategoryDisplayLabel,
} from "./knowledge-categories";
import type { WikiCategory, WikiFilter, WikiNode } from "./types";
import type { KnView } from "./use-kn-view";

/**
 * Wiki 动态分类筛选条（`all` → 10 类内置种子 → 已固化自定义类 → 自动发现类 → `other`）
 * 与原生 `<details>` 可折叠分组目录。
 */

function categoryOf(node: WikiNode): WikiCategory {
	return node.category ?? classifyWikiNode(node);
}

function summarizeWikiNodes(
	nodes: readonly WikiNode[],
	categoriesState: VaultCategoriesResultView | null | undefined,
) {
	const counts: Record<string, number> = { all: nodes.length, other: 0 };
	for (const cat of KNOWLEDGE_CATEGORIES) counts[cat] = 0;
	const tagCounts = new Map<string, number>();
	for (const node of nodes) {
		const cat = categoryOf(node);
		counts[cat] = (counts[cat] ?? 0) + 1;
		for (const tag of node.tags ?? [node.kind]) {
			if (tag) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
		}
	}
	const entryMap = indexVaultCategories(categoriesState);
	const custom = (categoriesState?.categories ?? [])
		.filter((entry) => !entry.builtIn && !BUILTIN_WIKI_CATEGORY_SET.has(entry.id))
		.map((entry) => ({ id: entry.id, count: counts[entry.id] ?? entry.count }));
	const discoveredIds = new Set<string>();
	const discovered: Array<{ id: string; count: number }> = [];
	for (const entry of categoriesState?.discovered ?? []) {
		discoveredIds.add(entry.id);
		discovered.push({ id: entry.id, count: counts[entry.id] ?? entry.count });
	}
	for (const [cat, count] of Object.entries(counts)) {
		if (cat === "all" || cat === "other" || BUILTIN_WIKI_CATEGORY_SET.has(cat)) continue;
		if (!entryMap.has(cat) && count > 0) {
			discoveredIds.add(cat);
			discovered.push({ id: cat, count });
		}
	}
	const tags = [...tagCounts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 8)
		.map(([name]) => name);
	return {
		counts,
		tags,
		entryMap,
		discoveredIds,
		filterOrder: buildWikiFilterOrder(counts.other ?? 0, { custom, discovered }),
	};
}

export function WikiFilterBar({
	view,
	trailing,
	onManageCategories,
}: {
	view: KnView;
	trailing?: ReactNode;
	onManageCategories?: () => void;
}) {
	const t = useT();
	const { counts, tags, entryMap, discoveredIds, filterOrder } = useMemo(
		() => summarizeWikiNodes(view.data.nodes, view.categoriesState),
		[view.data.nodes, view.categoriesState],
	);
	const items = [
		...filterOrder.map((cat) => {
			const baseLabel = resolveCategoryDisplayLabel(cat, entryMap.get(cat), t, "cat");
			const label = discoveredIds.has(cat)
				? `${baseLabel} · ${t("memoryPage.v2.wiki.discoveredTag")}`
				: baseLabel;
			return {
				id: `cat:${cat}`,
				label,
				count: counts[cat] ?? 0,
				active: view.nav.wikiCat === cat,
			};
		}),
		...(tags.length > 1
			? tags.map((tag) => ({
					id: `tag:${tag}`,
					label: `#${tag}`,
					active: view.nav.wikiTag === tag,
				}))
			: []),
	];

	const handleToggle = (id: string) => {
		if (id.startsWith("cat:")) {
			const cat = id.slice(4) as WikiFilter;
			view.patch({ wikiCat: cat, wikiExpandAll: false });
		} else if (id.startsWith("tag:")) {
			const tag = id.slice(4);
			view.patch({ wikiTag: view.nav.wikiTag === tag ? "" : tag });
		}
	};

	return (
		<div className="v2-kn-wiki-filters" data-testid="wiki-filter-bar">
			<FilterPillGroup
				className="v2-kn-wiki-pills"
				mode="multi"
				ariaLabel={t("memoryPage.v2.wiki.filterLabel")}
				items={items}
				onToggle={handleToggle}
			/>
			{(onManageCategories || trailing) && (
				<div className="v2-kn-row">
					{onManageCategories && view.vault.kind === "ready" && (
						<V2Button
							size="xs"
							variant="ghost"
							onClick={onManageCategories}
							data-testid="wiki-manage-categories-btn"
						>
							{t("memoryPage.v2.wiki.manageCategories")}
						</V2Button>
					)}
					{trailing}
				</div>
			)}
		</div>
	);
}

function WikiDirEntryRow({ node, canDelete, view }: { node: WikiNode; canDelete: boolean; view: KnView }) {
	const t = useT();
	return (
		<div className="v2-kn-index-row">
			<div className="v2-kn-index-text">
				<div className="v2-kn-row">
					<span className="v2-kn-index-slug">[[{node.slug}]]</span>
					<MetaTag>{node.kind}</MetaTag>
					{node.tier === "hub" && <MetaTag>{t("memoryPage.v2.wiki.hubTag")}</MetaTag>}
					{node.solidified && <StatusChip tone="ok">{t("memoryPage.v2.wiki.solidTag")}</StatusChip>}
				</div>
				<p>{node.summary}</p>
			</div>
			<div className="v2-kn-row">
				<V2Button size="sm" onClick={() => view.actions.focusWiki(node.id, false)}>
					{t("memoryPage.v2.wiki.viewLinks")}
				</V2Button>
				<TrashButton
					label={t("memoryPage.v2.delete.button")}
					title={
						canDelete ? t("memoryPage.v2.delete.trashWikiHint") : t("memoryPage.v2.delete.unboundReason")
					}
					disabled={!canDelete}
					compact
					onClick={() => void view.actions.deleteVaultFile(node.id, node.slug)}
				/>
			</div>
		</div>
	);
}

export function WikiGroupedDirectory({ view }: { view: KnView }) {
	const t = useT();
	const canDelete = view.vault.kind === "ready";
	const entryMap = useMemo(() => indexVaultCategories(view.categoriesState), [view.categoriesState]);
	const groups = useMemo(() => {
		const buckets = new Map<WikiCategory, WikiNode[]>();
		for (const node of view.derived.filteredNodes) {
			const cat = categoryOf(node);
			const list = buckets.get(cat) ?? [];
			list.push(node);
			buckets.set(cat, list);
		}
		const custom = (view.categoriesState?.categories ?? [])
			.filter((entry) => !entry.builtIn && !BUILTIN_WIKI_CATEGORY_SET.has(entry.id))
			.map((entry) => ({ id: entry.id, count: buckets.get(entry.id)?.length ?? entry.count }));
		const discovered = [...buckets.keys()]
			.filter((cat) => cat !== "other" && !BUILTIN_WIKI_CATEGORY_SET.has(cat))
			.map((id) => ({ id, count: buckets.get(id)?.length ?? 0 }));
		const ordered = buildWikiFilterOrder(buckets.get("other")?.length ?? 0, { custom, discovered }).filter(
			(cat): cat is WikiCategory => cat !== "all",
		);
		for (const cat of buckets.keys()) {
			if (!ordered.includes(cat)) ordered.push(cat);
		}
		return ordered.map((cat) => ({ cat, items: buckets.get(cat) ?? [] })).filter((g) => g.items.length > 0);
	}, [view.derived.filteredNodes, view.categoriesState]);

	if (groups.length === 0) {
		const hasFilter = Boolean(view.nav.query.trim() || view.nav.wikiCat !== "all" || view.nav.wikiTag);
		return (
			<div className="v2-kn-empty v2-kn-wiki-empty" data-testid="wiki-dir-empty">
				<p>{t("memoryPage.v2.wiki.emptyFiltered")}</p>
				{hasFilter && (
					<V2Button
						size="sm"
						onClick={() => view.patch({ query: "", wikiCat: "all", wikiTag: "", wikiExpandAll: false })}
						data-testid="wiki-clear-filters-btn"
					>
						{t("memoryPage.v2.wiki.clearFilters")}
					</V2Button>
				)}
			</div>
		);
	}

	return (
		<div className="v2-kn-index" data-testid="wiki-grouped-directory">
			{groups.map(({ cat, items }) => (
				<details key={cat} className="v2-kn-dir-group" open={cat === "wiki" || groups.length <= 2}>
					<summary className="v2-kn-dir-summary">
						<span className="v2-kn-dir-title">
							{resolveCategoryDisplayLabel(cat, entryMap.get(cat), t, "group")}
						</span>
						<CountBadge count={items.length} />
					</summary>
					<div className="v2-kn-dir-list">
						{items.map((node) => (
							<WikiDirEntryRow key={node.id} node={node} canDelete={canDelete} view={view} />
						))}
					</div>
				</details>
			))}
		</div>
	);
}
