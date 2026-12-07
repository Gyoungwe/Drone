import { isPaperOrLiteratureNote } from "../reader/vault-reader-client";
import type { WikiCategory, WikiFilter } from "./types";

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

export const ALL_WIKI_CATEGORIES: readonly WikiCategory[] = [...KNOWLEDGE_CATEGORIES, "other"];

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

/** 构造筛选条顺序：`all` 恒排首位，其后严格按 `KNOWLEDGE_CATEGORIES` 展示 10 大标准类；`other` 仅在计数 >0 时展示。 */
export function buildWikiFilterOrder(otherCount: number): WikiFilter[] {
	const base: WikiFilter[] = ["all", ...KNOWLEDGE_CATEGORIES];
	if (otherCount > 0) base.push("other");
	return base;
}
