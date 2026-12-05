import { useMemo } from "react";
import { useT } from "../../i18n";
import { TrashButton } from "./KnParts";
import type { WikiCategory, WikiFilter, WikiNode } from "./types";
import type { KnView } from "./use-kn-view";
import { classifyWikiNode } from "./vault-data";

/**
 * Wiki 多维分类筛选条（概念词条 [默认] / 全部 / 文献 / 软件 / 项目 / 笔记 + 标签）
 * 与原生 `<details>` 可折叠分组目录。
 */

const WIKI_FILTERS: readonly WikiFilter[] = ["concept", "all", "paper", "software", "project", "note"];
const CATEGORY_ORDER: readonly WikiCategory[] = ["concept", "paper", "software", "project", "note"];

function categoryOf(node: WikiNode): WikiCategory {
	return node.category ?? classifyWikiNode(node);
}

export function WikiFilterBar({ view }: { view: KnView }) {
	const t = useT();
	const { counts, tags } = useMemo(() => {
		const map: Record<WikiFilter, number> = {
			concept: 0,
			all: view.data.nodes.length,
			paper: 0,
			software: 0,
			project: 0,
			note: 0,
		};
		const tagCounts = new Map<string, number>();
		for (const node of view.data.nodes) {
			const cat = categoryOf(node);
			map[cat] += 1;
			for (const tag of node.tags ?? [node.kind]) {
				if (tag) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
			}
		}
		const topTags = [...tagCounts.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 8)
			.map(([name]) => name);
		return { counts: map, tags: topTags };
	}, [view.data.nodes]);

	return (
		<div className="v2-kn-wiki-filters" data-testid="wiki-filter-bar">
			<div className="v2-kn-wiki-cats" role="tablist" aria-label={t("memoryPage.v2.wiki.filterLabel")}>
				{WIKI_FILTERS.map((cat) => (
					<button
						key={cat}
						type="button"
						role="tab"
						aria-selected={view.nav.wikiCat === cat}
						className={view.nav.wikiCat === cat ? "v2-kn-cat-pill is-on" : "v2-kn-cat-pill"}
						onClick={() => view.patch({ wikiCat: cat, wikiExpandAll: false })}
					>
						<span>{t(`memoryPage.v2.wiki.cat.${cat}`)}</span>
						<span className="v2-kn-cat-count">{counts[cat]}</span>
					</button>
				))}
			</div>
			{tags.length > 1 && (
				<div className="v2-kn-wiki-tags">
					<button
						type="button"
						className={!view.nav.wikiTag ? "v2-kn-tag-pill is-on" : "v2-kn-tag-pill"}
						aria-pressed={!view.nav.wikiTag}
						onClick={() => view.patch({ wikiTag: "" })}
					>
						{t("memoryPage.v2.wiki.allTags")}
					</button>
					{tags.map((tag) => (
						<button
							key={tag}
							type="button"
							className={view.nav.wikiTag === tag ? "v2-kn-tag-pill is-on" : "v2-kn-tag-pill"}
							aria-pressed={view.nav.wikiTag === tag}
							onClick={() => view.patch({ wikiTag: view.nav.wikiTag === tag ? "" : tag })}
						>
							#{tag}
						</button>
					))}
				</div>
			)}
		</div>
	);
}

export function WikiGroupedDirectory({ view }: { view: KnView }) {
	const t = useT();
	const canDelete = view.vault.kind === "ready";
	const groups = useMemo(() => {
		const buckets = new Map<WikiCategory, WikiNode[]>();
		for (const cat of CATEGORY_ORDER) buckets.set(cat, []);
		for (const node of view.derived.filteredNodes) {
			const cat = categoryOf(node);
			buckets.get(cat)?.push(node);
		}
		return CATEGORY_ORDER.map((cat) => ({ cat, items: buckets.get(cat) ?? [] })).filter(
			(g) => g.items.length > 0,
		);
	}, [view.derived.filteredNodes]);

	if (groups.length === 0) {
		return <div className="v2-kn-empty">{t("memoryPage.v2.wiki.emptyFiltered")}</div>;
	}

	return (
		<div className="v2-kn-index" data-testid="wiki-grouped-directory">
			{groups.map(({ cat, items }) => (
				<details key={cat} className="v2-kn-dir-group" open={cat === "concept" || groups.length <= 2}>
					<summary className="v2-kn-dir-summary">
						<span className="v2-kn-dir-title">{t(`memoryPage.v2.wiki.group.${cat}`)}</span>
						<span className="v2-kn-mono v2-kn-cat-count">{items.length}</span>
					</summary>
					<div className="v2-kn-dir-list">
						{items.map((n) => (
							<div key={n.id} className="v2-kn-index-row">
								<div className="v2-kn-index-text">
									<div className="v2-kn-row">
										<span className="v2-kn-index-slug">[[{n.slug}]]</span>
										<span className="v2-kn-tag">{n.kind}</span>
										{n.tier === "hub" && <span className="v2-kn-tag">{t("memoryPage.v2.wiki.hubTag")}</span>}
										{n.solidified && <span className="v2-kn-ok-tag">{t("memoryPage.v2.wiki.solidTag")}</span>}
									</div>
									<p>{n.summary}</p>
								</div>
								<div className="v2-kn-row">
									<button
										type="button"
										className="v2-cap-btn is-small"
										onClick={() => view.actions.focusWiki(n.id, false)}
									>
										{t("memoryPage.v2.wiki.viewLinks")}
									</button>
									<TrashButton
										label={t("memoryPage.v2.delete.button")}
										title={
											canDelete
												? t("memoryPage.v2.delete.trashWikiHint")
												: t("memoryPage.v2.delete.unboundReason")
										}
										disabled={!canDelete}
										compact
										onClick={() => void view.actions.deleteVaultFile(n.id, n.slug)}
									/>
								</div>
							</div>
						))}
					</div>
				</details>
			))}
		</div>
	);
}
