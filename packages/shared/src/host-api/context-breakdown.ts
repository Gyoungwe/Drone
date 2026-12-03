import type { ImageInput } from "../session";

/**
 * 上下文构成（T734）：当前会话送给模型的上下文按类别拆开的只读快照。
 * 分项是估算（中文修正估算器）；有真实用量时按真实总量等比校准。快照只带标题与 token 数，
 * 原文用 getContextSegment 按段另取，不随刷新整包推送。
 */
export const CONTEXT_CATEGORY_IDS = [
	"system",
	"instructions",
	"memory",
	"skills",
	"builtinTools",
	"extensionTools",
	"mcpTools",
	"user",
	"assistant",
	"tools",
	"summary",
	"reserve",
	"free",
] as const;
export type ContextCategoryId = (typeof CONTEXT_CATEGORY_IDS)[number];

/** 段的种类：界面据此选文案（中英双语），label 是原样的名称 / 路径 / 摘录。 */
export type ContextSegmentKind =
	| "section"
	| "file"
	| "skill"
	| "tool"
	| "memory"
	| "user"
	| "custom"
	| "assistant"
	| "toolCall"
	| "toolResult"
	| "bash"
	| "compaction"
	| "branch";

export interface ContextSegmentInfo {
	/** 取原文用的编号；没有 id 的段（空闲、预留）不能展开 */
	id: string;
	kind: ContextSegmentKind;
	/** 名称或已脱敏的短摘录；不受信任项目的记忆为空串 */
	label: string;
	tokens: number;
	/** 段里附带的图片张数（上传的图片、工具返回的截图） */
	images?: number;
}

export interface ContextCategoryInfo {
	id: ContextCategoryId;
	tokens: number;
	/** 占上下文窗口的百分比（窗口未知时占已用总量） */
	percent: number;
	segments: ContextSegmentInfo[];
	/** 段太多时只列最近的若干段，其余合计在这里 */
	omitted?: { count: number; tokens: number };
}

export interface ContextBreakdown {
	contextWindow: number | null;
	/** 已用 token：有真实用量时等于真实总量，否则为估算合计 */
	usedTokens: number;
	/** 未校准的估算合计（用来看估算偏差） */
	estimatedTokens: number;
	/** true = 已按服务商回报的真实用量校准 */
	calibrated: boolean;
	categories: ContextCategoryInfo[];
}

/** 一段原文（已按 redactRecall 脱敏并限制大小）；withheld = 不受信任项目的记忆，不给原文。 */
export interface ContextSegmentText {
	text: string;
	images: ImageInput[];
	withheld: boolean;
	/** 内容过长或图片超出返回上限时为 true。 */
	truncated: boolean;
}
