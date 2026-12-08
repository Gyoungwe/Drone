import { type ReactNode, useMemo } from "react";
import { useT } from "../../i18n";
import { CountBadge, FilterPillGroup, MetaTag, StatusChip, V2Button } from "../primitives";
import { TrashButton } from "./KnParts";
import { ALL_WIKI_CATEGORIES, buildWikiFilterOrder, classifyWikiNode } from "./knowledge-categories";
import type { WikiCategory, WikiFilter, WikiNode } from "./types";
import type { KnView } from "./use-kn-view";

/**
 * Wiki 统一 10 大分类筛选条（对齐 `drone-note/1`：综述与概念 / 文献 / 方法 / 工具 / 数据集 / 灵感 / 课题 / 计算批次 / 日记 / 待整理，
 * 兜底 `other` 仅在计数 > 0 时显示）与原生 `<details>` 可折叠分组目录。
 */

function categoryOf(node: WikiNode): WikiCategory {
	return node.category ?? classifyWikiNode(node);
}

function summarizeWikiNodes(nodes: readonly WikiNode[]) {
	const counts: Record<WikiFilter, number> = {
		all: nodes.length,
		wiki: 0,
		paper: 0,
		method: 0,
		software: 0,
		dataset: 0,
		idea: 0,
		project: 0,
		run: 0,
		journal: 0,
		inbox: 0,
		other: 0,
	};
	const tagCounts = new Map<string, number>();
	for (const node of nodes) {
		counts[categoryOf(node)] += 1;
		for (const tag of node.tags ?? [node.kind]) {
			if (tag) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
		}
	}
	const tags = [...tagCounts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 8)
		.map(([name]) => name);
	return { counts, tags, filterOrder: buildWikiFilterOrder(counts.other) };
}

export function WikiFilterBar({ view, trailing }: { view: KnView; trailing?: ReactNode }) {
	const t = useT();
	const { counts, tags, filterOrder } = useMemo(() => summarizeWikiNodes(view.data.nodes), [view.data.nodes]);
	const items = [
		...filterOrder.map((cat) => ({
			id: `cat:${cat}`,
			label: t(`memoryPage.v2.wiki.cat.${cat}`),
			count: counts[cat],
			active: view.nav.wikiCat === cat,
		})),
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
			{trailing}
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
	const groups = useMemo(() => {
		const buckets = new Map<WikiCategory, WikiNode[]>();
		for (const cat of ALL_WIKI_CATEGORIES) buckets.set(cat, []);
		for (const node of view.derived.filteredNodes) buckets.get(categoryOf(node))?.push(node);
		return ALL_WIKI_CATEGORIES.map((cat) => ({ cat, items: buckets.get(cat) ?? [] })).filter(
			(g) => g.items.length > 0,
		);
	}, [view.derived.filteredNodes]);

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
						<span className="v2-kn-dir-title">{t(`memoryPage.v2.wiki.group.${cat}`)}</span>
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
