import type { LiteratureCopy } from "./literature-copy";
import type { BookshelfItem } from "./literature-storage";

export type LiteratureCategory = "journal" | "book" | "software" | "review";
export type ShelfCategoryFilter = "all" | LiteratureCategory | "recent";

export const LITERATURE_CATEGORIES: readonly LiteratureCategory[] = [
	"journal",
	"book",
	"software",
	"review",
] as const;

const CATEGORY_OVERRIDES_KEY = "drone:v2:lit:categories";

const SOFTWARE_RE =
	/\b(software|package|tool|toolkit|pipeline|vignette|manual|tutorial|protocol|benchmark|algorithm|framework|cli|sdk|api|methods?|r-package|bioconductor|python|github|cran|bioinfo)\b|软件|工具|流程|方法|教程|手册|脚本/i;

const BOOK_RE =
	/\b(book|monograph|handbook|textbook|edition|chapter|volume|press|springer|wiley|cambridge|oxford|guidebook)\b|书籍|专著|教材|第.+版|全书/i;

const REVIEW_RE =
	/\b(review|survey|perspective|commentary|notes?|summary|outline|draft|digest|briefing)\b|综述|笔记|文稿|摘要|总结|评述/i;

export function readCategoryOverrides(): Record<string, LiteratureCategory> {
	try {
		if (typeof localStorage === "undefined") return {};
		const raw = localStorage.getItem(CATEGORY_OVERRIDES_KEY);
		if (!raw) return {};
		const parsed: unknown = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? (parsed as Record<string, LiteratureCategory>) : {};
	} catch {
		return {};
	}
}

export function writeCategoryOverride(
	path: string,
	category: LiteratureCategory,
): Record<string, LiteratureCategory> {
	const next = { ...readCategoryOverrides(), [path]: category };
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(CATEGORY_OVERRIDES_KEY, JSON.stringify(next));
		}
	} catch {
		// ignore quota errors
	}
	return next;
}

export function inferLiteratureCategory(
	item: BookshelfItem,
	overrides?: Record<string, LiteratureCategory>,
): LiteratureCategory {
	const manual = overrides?.[item.path];
	if (manual && LITERATURE_CATEGORIES.includes(manual)) return manual;

	const hay = `${item.title} ${item.path}`;
	if (SOFTWARE_RE.test(hay)) return "software";
	if (BOOK_RE.test(hay) || (typeof item.totalPages === "number" && item.totalPages >= 80)) return "book";
	if (REVIEW_RE.test(hay)) return "review";
	if (item.ext === "MD") return "review";
	return "journal";
}

export function nextLiteratureCategory(current: LiteratureCategory): LiteratureCategory {
	const idx = LITERATURE_CATEGORIES.indexOf(current);
	return LITERATURE_CATEGORIES[(idx + 1) % LITERATURE_CATEGORIES.length] ?? "journal";
}

export function categoryLabel(category: LiteratureCategory, copy: LiteratureCopy): string {
	switch (category) {
		case "journal":
			return copy.shelf.filterJournal;
		case "book":
			return copy.shelf.filterBook;
		case "software":
			return copy.shelf.filterSoftware;
		case "review":
			return copy.shelf.filterReview;
	}
}

/** 从标题或路径提取简短刊名/来源徽章文本，用于封面刊头。 */
export function derivePublicationMasthead(item: BookshelfItem, category: LiteratureCategory): string {
	const yearMatch = `${item.title} ${item.path}`.match(/\b(19|20)\d{2}\b/);
	const year = yearMatch ? ` · ${yearMatch[0]}` : "";
	if (category === "journal") {
		const journalHint = item.title.match(
			/\b(Nature|Science|Cell|PNAS|Insect Science|Bioinformatics|Genome Biology|Nucleic Acids Research|Lancet|eLife)\b/i,
		);
		if (journalHint?.[1]) return `${journalHint[1]}${year}`;
		return `JOURNAL${year}`;
	}
	if (category === "book") return `MONOGRAPH${year}`;
	if (category === "software") return `METHODS${year}`;
	return `REVIEW${year}`;
}
