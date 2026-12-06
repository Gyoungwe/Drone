import type { ContextBreakdown, ContextSegmentInfo, UIMessage } from "@drone/shared";
import type { MessageKey } from "../../i18n";
import { formatTokenCount } from "../../lib/format";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

export const BUDGET_WARN_USD = 15;
export const BUDGET_PAUSE_USD = 50;

export type BudgetGuardrailLevel = "normal" | "warn" | "paused";

export interface SessionBudgetSummary {
	readonly totalCost: number;
	readonly warnThreshold: number;
	readonly pauseThreshold: number;
	readonly level: BudgetGuardrailLevel;
}

export type ContextBucketId = "system" | "tools" | "skills" | "mcp" | "memory" | "history";

export interface ContextBucketSummary {
	readonly id: ContextBucketId;
	readonly tokens: number;
	readonly percent: number;
}

const CJK_CHAR_RE = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/gu;

/** 12345 → 12.3k；100k 以上不带小数。 */
export function formatTokens(n: number): string {
	return formatTokenCount(n, { millions: false, roundAbove100k: true });
}

/** 是否包含中日韩（CJK）字符。 */
export function hasCjkText(text: string): boolean {
	CJK_CHAR_RE.lastIndex = 0;
	return CJK_CHAR_RE.test(text);
}

/**
 * CJK 加权 token 估算修正器：
 * 英文/ASCII 约 0.25 token/字符，CJK 汉字与全角标点在主流 BPE 分词器中约 1.5 token/字符。
 */
export function estimateCjkWeightedTokens(text: string): number {
	if (!text) return 0;
	const cjkMatches = text.match(CJK_CHAR_RE);
	const cjkCount = cjkMatches ? cjkMatches.length : 0;
	const otherCount = Math.max(0, text.length - cjkCount);
	return Math.ceil(cjkCount * 1.5 + otherCount * 0.25);
}

/** 将明细归并为六大核心项：系统契约 / 常驻工具 / 激活技能 / MCP / 长期记忆 / 对话历史。 */
export function summarizeContextBuckets(breakdown: ContextBreakdown): readonly ContextBucketSummary[] {
	const totals: Record<ContextBucketId, { tokens: number; percent: number }> = {
		system: { tokens: 0, percent: 0 },
		tools: { tokens: 0, percent: 0 },
		skills: { tokens: 0, percent: 0 },
		mcp: { tokens: 0, percent: 0 },
		memory: { tokens: 0, percent: 0 },
		history: { tokens: 0, percent: 0 },
	};
	for (const category of breakdown.categories) {
		const bucket = bucketForCategory(category.id);
		if (!bucket) continue;
		totals[bucket].tokens += category.tokens;
		totals[bucket].percent += category.percent;
	}
	return (["system", "tools", "skills", "mcp", "memory", "history"] as const).map((id) => ({
		id,
		tokens: totals[id].tokens,
		percent: totals[id].percent,
	}));
}

function bucketForCategory(id: string): ContextBucketId | null {
	if (id === "system" || id === "instructions") return "system";
	if (id === "builtinTools" || id === "extensionTools") return "tools";
	if (id === "skills") return "skills";
	if (id === "mcpTools") return "mcp";
	if (id === "memory") return "memory";
	if (id === "user" || id === "assistant" || id === "tools" || id === "summary") return "history";
	return null;
}

/** 汇总当前会话所有助手消息的累计花费，并映射为正常（<$15）/ 提醒（≥$15）/ 暂停保护（≥$50）。 */
export function summarizeSessionBudget(messages: readonly UIMessage[]): SessionBudgetSummary {
	let totalCost = 0;
	for (const message of messages) {
		if (message.kind !== "assistant") continue;
		const cost = message.usage?.cost;
		if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) {
			totalCost += cost;
		}
	}
	const level: BudgetGuardrailLevel =
		totalCost >= BUDGET_PAUSE_USD ? "paused" : totalCost >= BUDGET_WARN_USD ? "warn" : "normal";
	return {
		totalCost,
		warnThreshold: BUDGET_WARN_USD,
		pauseThreshold: BUDGET_PAUSE_USD,
		level,
	};
}

const SECTION_NAMES = new Set([
	"preamble",
	"tools",
	"rules",
	"docs",
	"addendum",
	"cwd",
	"project_context",
	"skills",
]);
const isSectionName = (
	name: string,
): name is "preamble" | "tools" | "rules" | "docs" | "addendum" | "cwd" | "project_context" | "skills" =>
	SECTION_NAMES.has(name);

/** 路径的最后两级（`proj/AGENTS.md`），同名说明文件也分得开。 */
const shortPath = (path: string) => path.split(/[\\/]/u).filter(Boolean).slice(-2).join("/") || path;

/** 只有对话类的段需要种类小标（你 / 宿主注入、调用 / 输出 / 命令、压缩 / 分支摘要），其余与所在分类重复。 */
const CHIP_KINDS = new Set<ContextSegmentInfo["kind"]>([
	"user",
	"custom",
	"toolCall",
	"toolResult",
	"bash",
	"compaction",
	"branch",
]);
export const showsKindChip = (kind: ContextSegmentInfo["kind"]) => CHIP_KINDS.has(kind);

/** 段在列表里显示的名字：提示词段用译名，说明文件取文件名，空摘录按有无图片给说明。 */
export function segmentLabel(segment: ContextSegmentInfo, t: Translate): string {
	if (segment.kind === "memory" && !segment.label) return t("message.v2.panel.ctx.withheld");
	if (segment.kind === "section" && isSectionName(segment.label))
		return t(`message.v2.panel.ctx.section.${segment.label}`);
	const images = segment.images ? t("message.v2.panel.ctx.imagesN", { n: segment.images }) : "";
	const label = segment.kind === "file" ? shortPath(segment.label) : segment.label;
	if (!label) return images || t("message.v2.panel.ctx.noText");
	return images ? `${label} · ${images}` : label;
}
