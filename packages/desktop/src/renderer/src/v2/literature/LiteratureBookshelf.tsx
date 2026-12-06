import { useCallback, useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n";
import { LiteratureCoverThumb } from "./LiteratureCoverThumb";
import {
	categoryLabel,
	inferLiteratureCategory,
	type LiteratureCategory,
	nextLiteratureCategory,
	readCategoryOverrides,
	type ShelfCategoryFilter,
	writeCategoryOverride,
} from "./literature-categories";
import { useLitCopy } from "./literature-copy";
import {
	type BookshelfItem,
	fetchVaultLiterature,
	mergeBookshelfItems,
	type RecentPaper,
} from "./literature-storage";

export type { BookshelfItem };
export type ShelfFilter = ShelfCategoryFilter;

/** 融合本地阅读历史与已绑定知识库中的文献条目，按路径去重并置顶排序。 */
export function useBookshelfItems(recent: readonly RecentPaper[], cwd: string | null): BookshelfItem[] {
	const [vaultItems, setVaultItems] = useState<BookshelfItem[]>([]);
	useEffect(() => {
		let cancelled = false;
		void fetchVaultLiterature(cwd).then((loaded) => {
			if (!cancelled) setVaultItems(loaded);
		});
		return () => {
			cancelled = true;
		};
	}, [cwd]);
	return useMemo(() => mergeBookshelfItems(recent, vaultItems), [recent, vaultItems]);
}

function formatProgress(
	item: BookshelfItem,
	t: ReturnType<typeof useT>,
): { text: string; pct: number | null } {
	if (item.lastPage && item.totalPages && item.totalPages > 0) {
		return {
			text: t("literature.shelf.pageProgress", { page: item.lastPage, total: item.totalPages }),
			pct: Math.min(100, Math.round((item.lastPage / item.totalPages) * 100)),
		};
	}
	if (item.lastPage && item.ext === "PDF") {
		return { text: t("literature.shelf.pageCurrent", { page: item.lastPage }), pct: null };
	}
	if (!item.lastOpenedAt) return { text: t("literature.shelf.vaultSynced"), pct: null };
	const diffMin = Math.max(0, Math.floor((Date.now() - item.lastOpenedAt) / 60_000));
	if (diffMin < 2) return { text: t("literature.shelf.justNow"), pct: null };
	if (diffMin < 60) return { text: t("literature.shelf.minutesAgo", { n: diffMin }), pct: null };
	const diffHour = Math.floor(diffMin / 60);
	const text =
		diffHour < 24
			? t("literature.shelf.hoursAgo", { n: diffHour })
			: t("literature.shelf.daysAgo", { n: Math.floor(diffHour / 24) });
	return { text, pct: null };
}

function formatPathHint(filePath: string): string {
	const parts = filePath.split(/[/\\]/).filter(Boolean);
	return parts.length <= 2 ? filePath : `…/${parts.slice(-2).join("/")}`;
}

function BookshelfCard({
	item,
	category,
	active,
	onOpen,
	onCycleCategory,
	onTogglePin,
	onRemove,
}: {
	item: BookshelfItem;
	category: LiteratureCategory;
	active: boolean;
	onOpen: (item: BookshelfItem) => void;
	onCycleCategory: (path: string, current: LiteratureCategory) => void;
	onTogglePin: (path: string) => void;
	onRemove: (path: string) => void;
}) {
	const t = useT();
	const copy = useLitCopy();
	const progress = formatProgress(item, t);
	return (
		<article
			className={`v2-lit-card v2-lit-cover-card${active ? " is-active" : ""}${item.pinned ? " is-pinned" : ""}`}
			data-testid="lit-shelf-card"
			data-path={item.path}
			data-category={category}
		>
			<LiteratureCoverThumb item={item} category={category} progressPct={progress.pct} />
			<header className="v2-lit-card-head">
				<div className="v2-lit-card-badges">
					<button
						type="button"
						className={`v2-lit-cat-badge is-cat-${category}`}
						data-testid="lit-shelf-category-badge"
						title={copy.shelf.categoryCycleHint}
						onClick={() => onCycleCategory(item.path, category)}
					>
						{categoryLabel(category, copy)}
					</button>
					{item.pinned && <span className="v2-lit-pill-tag">{t("literature.shelf.pinnedBadge")}</span>}
					{item.source === "vault" && (
						<span className="v2-lit-pill-tag">{t("literature.shelf.vaultBadge")}</span>
					)}
				</div>
				<h3 className="v2-lit-card-title">
					<button type="button" className="v2-lit-card-open" onClick={() => onOpen(item)}>
						{item.title}
					</button>
				</h3>
			</header>
			<div className="v2-lit-card-meta">
				<div className="v2-lit-card-stats">
					<span className="v2-lit-card-progress">{progress.text}</span>
					{item.trailCount > 0 && (
						<span className="v2-lit-card-notes" data-testid="lit-shelf-card-notes">
							{t("literature.shelf.notesCount", { count: item.trailCount })}
						</span>
					)}
				</div>
				<p className="v2-lit-card-path" title={item.path}>
					{formatPathHint(item.path)}
				</p>
			</div>
			<footer className="v2-lit-card-foot">
				<span className="v2-lit-card-open-hint">{t("literature.shelf.openAction")} →</span>
				{item.source === "recent" && (
					<div className="v2-lit-card-actions">
						<button
							type="button"
							className="v2-lit-card-action"
							data-testid="lit-shelf-pin"
							aria-pressed={Boolean(item.pinned)}
							onClick={() => onTogglePin(item.path)}
						>
							{item.pinned ? t("literature.shelf.unpinAction") : t("literature.shelf.pinAction")}
						</button>
						<button
							type="button"
							className="v2-lit-card-action is-danger"
							data-testid="lit-shelf-remove"
							title={t("literature.shelf.removeHint")}
							onClick={() => onRemove(item.path)}
						>
							{t("literature.shelf.removeAction")}
						</button>
					</div>
				)}
			</footer>
		</article>
	);
}

function ShelfEmptyPrompt({ onPickFile }: { onPickFile: () => void }) {
	const t = useT();
	return (
		<div className="v2-lit-empty" data-testid="lit-shelf-empty">
			<svg
				className="v2-lit-botanical"
				width="56"
				height="56"
				viewBox="0 0 64 64"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.25"
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
			>
				<path d="M12 48c0-18 14-30 20-32 6 2 20 14 20 32M32 16v36M32 28c-6-2-10-6-12-10M32 34c6-2 10-6 12-10M16 52h32" />
			</svg>
			<h2 className="v2-lit-empty-title">{t("literature.shelf.emptyTitle")}</h2>
			<p className="v2-lit-empty-desc">{t("literature.shelf.emptyDesc")}</p>
			<button type="button" className="v2-cap-btn is-primary" onClick={onPickFile}>
				{t("literature.shelf.importBtn")}
			</button>
			<p className="v2-lit-empty-hint">{t("literature.empty.dropHint")}</p>
		</div>
	);
}

export interface LiteratureBookshelfProps {
	items: readonly BookshelfItem[];
	activePaperPath: string | null;
	onOpenPaper: (item: BookshelfItem) => void;
	onPickFile: () => void;
	onTogglePin: (path: string) => void;
	onRemovePaper: (path: string) => void;
}

function useBookshelfFilter(items: LiteratureBookshelfProps["items"]) {
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<ShelfFilter>("all");
	const [overrides, setOverrides] = useState<Record<string, LiteratureCategory>>(() =>
		readCategoryOverrides(),
	);
	const categorized = useMemo(
		() => items.map((item) => ({ item, category: inferLiteratureCategory(item, overrides) })),
		[items, overrides],
	);
	const counts = useMemo(() => {
		const map: Record<ShelfFilter, number> = {
			all: categorized.length,
			journal: 0,
			book: 0,
			software: 0,
			review: 0,
			recent: 0,
		};
		for (const entry of categorized) {
			map[entry.category] += 1;
			if (entry.item.source === "recent") map.recent += 1;
		}
		return map;
	}, [categorized]);
	const filtered = useMemo(() => {
		const needle = query.trim().toLowerCase();
		return categorized.filter(({ item, category }) => {
			if (filter === "recent" && item.source !== "recent") return false;
			if (filter !== "all" && filter !== "recent" && category !== filter) return false;
			return !needle || item.title.toLowerCase().includes(needle) || item.path.toLowerCase().includes(needle);
		});
	}, [categorized, filter, query]);
	const handleCycleCategory = useCallback((path: string, current: LiteratureCategory) => {
		setOverrides(writeCategoryOverride(path, nextLiteratureCategory(current)));
	}, []);
	return { query, setQuery, filter, setFilter, counts, filtered, handleCycleCategory };
}

export function LiteratureBookshelf({
	items,
	activePaperPath,
	onOpenPaper,
	onPickFile,
	onTogglePin,
	onRemovePaper,
}: LiteratureBookshelfProps) {
	const t = useT();
	const copy = useLitCopy();
	const { query, setQuery, filter, setFilter, counts, filtered, handleCycleCategory } =
		useBookshelfFilter(items);
	const filters: Array<{ id: ShelfFilter; label: string }> = [
		{ id: "all", label: copy.shelf.filterAll },
		{ id: "journal", label: copy.shelf.filterJournal },
		{ id: "book", label: copy.shelf.filterBook },
		{ id: "software", label: copy.shelf.filterSoftware },
		{ id: "review", label: copy.shelf.filterReview },
		{ id: "recent", label: copy.shelf.filterRecent },
	];
	return (
		<section className="v2-lit-shelf" data-testid="v2-lit-bookshelf" aria-label={t("literature.shelf.title")}>
			<div className="v2-lit-shelf-controls">
				<input
					type="search"
					className="v2-lit-shelf-search"
					data-testid="lit-shelf-search"
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					placeholder={t("literature.shelf.searchPlaceholder")}
					aria-label={t("literature.shelf.searchLabel")}
				/>
				<div className="v2-lit-shelf-filters" role="tablist" aria-label={t("literature.shelf.searchLabel")}>
					{filters.map((f) => (
						<button
							key={f.id}
							type="button"
							role="tab"
							aria-selected={filter === f.id}
							data-testid={`lit-shelf-filter-${f.id}`}
							className={`v2-lit-filter-pill${filter === f.id ? " is-active" : ""}`}
							onClick={() => setFilter(f.id)}
						>
							<span>{f.label}</span>
							{counts[f.id] > 0 && <span className="v2-lit-filter-count">{counts[f.id]}</span>}
						</button>
					))}
				</div>
			</div>
			{items.length === 0 ? (
				<ShelfEmptyPrompt onPickFile={onPickFile} />
			) : filtered.length === 0 ? (
				<div className="v2-lit-shelf-nomatch" data-testid="lit-shelf-nomatch">
					<p>{t("literature.shelf.noMatchTitle")}</p>
					<button
						type="button"
						className="v2-cap-btn is-small"
						onClick={() => {
							setQuery("");
							setFilter("all");
						}}
					>
						{t("literature.shelf.clearFilter")}
					</button>
				</div>
			) : (
				<div className="v2-lit-shelf-grid v2-lit-cover-grid" data-testid="lit-shelf-grid">
					{filtered.map(({ item, category }) => (
						<BookshelfCard
							key={item.path}
							item={item}
							category={category}
							active={item.path === activePaperPath}
							onOpen={onOpenPaper}
							onCycleCategory={handleCycleCategory}
							onTogglePin={onTogglePin}
							onRemove={onRemovePaper}
						/>
					))}
				</div>
			)}
		</section>
	);
}
