import type { VaultCategoriesResultView, VaultCategoryView } from "@drone/shared";
import type { MessageKey } from "../../i18n";
import { isPaperOrLiteratureNote } from "../reader/vault-reader-client";
import type { BuiltinWikiCategory, WikiCategory, WikiFilter } from "./types";

/**
 * 统一知识分类真源（对齐 `pi-knowledge` `drone-note/1` `KNOWLEDGE_CATEGORIES`）。
 * renderer 仅持轻量分类映射与 UI 展示顺序，不直接 import 领域扩展包。
 */
export const KNOWLEDGE_CATEGORIES = [
	"wiki",
	"paper",
	"method",
	"software",
	"dataset",
	"idea",
	"project",
	"run",
	"journal",
	"inbox",
] as const;

export type KnowledgeCategoryId = (typeof KNOWLEDGE_CATEGORIES)[number];
export const BUILTIN_WIKI_CATEGORY_SET = new Set<string>(KNOWLEDGE_CATEGORIES);
export const MAX_DISCOVERED_FILTER_PILLS = 12;

export const ALL_WIKI_CATEGORIES: readonly BuiltinWikiCategory[] = [...KNOWLEDGE_CATEGORIES, "other"];

const TYPE_PATTERNS: ReadonlyArray<readonly [KnowledgeCategoryId, RegExp]> = [
	["wiki", /^(?:wiki|concept|entity|overview|moc|综述|概念|实体)$/u],
	["paper", /^(?:paper|literature|source|reference|article|文献|论文)$/u],
	["method", /^(?:method|protocol|pipeline-step|workflow|assay|方法|流程)$/u],
	["software", /^(?:software|tool|script|module|cli|package|软件|工具|脚本)$/u],
	["dataset", /^(?:dataset|data|corpus|benchmark|数据集)$/u],
	["idea", /^(?:idea|hypothesis|想法|假设)$/u],
	["run", /^(?:run|run-result|batch|计算批次)$/u],
	["project", /^(?:claim|evidence|decision|question|artifact|explainer|result|project|课题|结论|证据)$/u],
	["journal", /^(?:journal|daily|weekly|log|diary|日记|周报)$/u],
	["inbox", /^(?:inbox|draft|scratch|待整理)$/u],
];

const PATH_PATTERNS: ReadonlyArray<readonly [KnowledgeCategoryId, RegExp]> = [
	["wiki", /(?:^|\/)(?:wiki|concepts?|entities)\//i],
	["run", /(?:^|\/)runs?\//i],
	["paper", /(?:^|\/)(?:library\/)?(?:papers?|literature|references?)\//i],
	["method", /(?:^|\/)(?:library\/)?(?:methods?|protocols?|pipelines?)\//i],
	["software", /(?:^|\/)(?:library\/)?(?:software|tools?|scripts?|modules?)\//i],
	["dataset", /(?:^|\/)(?:library\/)?(?:datasets?|data)\//i],
	["idea", /(?:^|\/)(?:ideas?|hypotheses)\//i],
	["journal", /(?:^|\/)(?:40-)?journal\//i],
	["inbox", /(?:^|\/)inbox\//i],
	["project", /(?:^|\/)(?:10-)?projects?\//i],
];

/** 按 frontmatter `type/kind` 与目录语义映射到 `drone-note/1` 10 大分类（兜底 `other`）。 */
export function classifyWikiNode(node: { kind: string; path?: string; id?: string }): WikiCategory {
	const kind = node.kind.trim().toLowerCase();
	const path = (node.path ?? node.id ?? "").trim().replaceAll("\\", "/");
	for (const [cat, re] of TYPE_PATTERNS) {
		if (re.test(kind)) return cat;
	}
	if (isPaperOrLiteratureNote(kind, path)) return "paper";
	for (const [cat, re] of PATH_PATTERNS) {
		if (re.test(path)) return cat;
	}
	return "other";
}

/** 构造筛选条顺序：`all` → 10 大内置种子 → 已固化自定义类（按计数降序）→ 自动发现类（前 12 个）→ `other`（>0 显示）。 */
export function buildWikiFilterOrder(
	otherCount: number,
	dynamic?: {
		custom?: readonly { id: string; count?: number }[];
		discovered?: readonly { id: string; count?: number }[];
	},
): WikiFilter[] {
	const seen = new Set<string>(["all", ...KNOWLEDGE_CATEGORIES, "other"]);
	const base: WikiFilter[] = ["all", ...KNOWLEDGE_CATEGORIES];
	const sortByCount = (list: readonly { id: string; count?: number }[]) =>
		[...list].sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.id.localeCompare(b.id));
	for (const entry of sortByCount(dynamic?.custom ?? [])) {
		if (!entry.id || seen.has(entry.id)) continue;
		seen.add(entry.id);
		base.push(entry.id);
	}
	let discoveredAdded = 0;
	for (const entry of sortByCount(dynamic?.discovered ?? [])) {
		if (discoveredAdded >= MAX_DISCOVERED_FILTER_PILLS) break;
		if (!entry.id || seen.has(entry.id)) continue;
		seen.add(entry.id);
		base.push(entry.id);
		discoveredAdded += 1;
	}
	if (otherCount > 0) base.push("other");
	return base;
}

/** 优先使用注册表自定义显示名；内置类未自定义时回退 i18n，未知自定义类回退 id。 */
export function resolveCategoryDisplayLabel(
	id: string,
	entry: Pick<VaultCategoryView, "id" | "label" | "builtIn"> | undefined,
	t: (key: MessageKey) => string,
	kind: "cat" | "group" = "cat",
): string {
	const customLabel = entry?.label.trim();
	if (customLabel) return customLabel;
	if (id === "all") return t("memoryPage.v2.wiki.cat.all");
	if (id === "other" || BUILTIN_WIKI_CATEGORY_SET.has(id)) {
		return t(`memoryPage.v2.wiki.${kind}.${id}` as MessageKey);
	}
	return id;
}

/** 建立 `id -> VaultCategoryView` 查找表（包含已固化类与自动发现类）。 */
export function indexVaultCategories(
	state: VaultCategoriesResultView | null | undefined,
): Map<string, VaultCategoryView> {
	const map = new Map<string, VaultCategoryView>();
	for (const entry of state?.categories ?? []) map.set(entry.id, entry);
	for (const entry of state?.discovered ?? []) {
		if (!map.has(entry.id)) map.set(entry.id, entry);
	}
	return map;
}
