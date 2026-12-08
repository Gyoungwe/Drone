import {
	CONTEXT_CATEGORY_IDS,
	type ContextBreakdown,
	type ContextCategoryId,
	type ContextCategoryInfo,
	type ContextSegmentInfo,
	type ContextSegmentText,
	type ImageInput,
} from "@drone/shared";
import { IMAGE_FULL_TOKENS } from "@gyoungwe/drone-harness/evaporation";
import { redactRecall } from "@gyoungwe/drone-harness/recall";
import type { ContextInjections } from "./context-injections";
import {
	conversationSegments,
	estimateSegmentTokens,
	fixedSegments,
	type RawSegment,
	type ToolSource,
} from "./context-segments";

/** 读上下文构成要用到的会话面（Pi AgentSession 的只读子集）。 */
export interface BreakdownSession {
	readonly messages: readonly unknown[];
	readonly systemPrompt: string;
	readonly isStreaming: boolean;
	readonly sessionManager: object;
	readonly model: { provider: string; id: string; contextWindow?: number } | undefined;
	readonly settingsManager: {
		isProjectTrusted(): boolean;
		getCompactionSettings(model?: { provider: string; id: string }): {
			enabled: boolean;
			reserveTokens: number;
		};
	};
	getContextUsage(): { tokens: number | null; contextWindow: number } | undefined;
	getActiveToolNames(): string[];
	getAllTools(): readonly ToolSource[];
}

type Measure = { tokens: number; label: string; images: number };
export type MeasuredSegment = ContextSegmentInfo & { category: ContextCategoryId };

export interface BreakdownTotals {
	/** 服务商回报的真实用量（getContextUsage）；刚压缩完未知为 null */
	tokens: number | null;
	contextWindow: number | null;
	/** 自动压缩预留（Pi 的 compaction.reserveTokens；关闭自动压缩为 0） */
	reserve: number;
}

/** 每类最多列出的段数（最近的在后）；更早的合计进 omitted，免得长会话一次推几千行。 */
export const SEGMENT_LIMIT = 150;
export const SEGMENT_TEXT_LIMIT = 50_000;
const SEGMENT_IMAGE_LIMIT = 2_000_000;
const SEGMENT_IMAGE_COUNT_LIMIT = 8;
const LABEL_MAX = 60;

/** 名称与摘录脱敏后截短；说明文件的标签是完整路径（界面要用它打开文件），不截。 */
const clip = (text: string) => redactRecall(text).replaceAll(/\s+/gu, " ").trim().slice(0, LABEL_MAX);

function category(
	id: ContextCategoryId,
	tokens: number,
	segments: MeasuredSegment[],
	base: number,
): ContextCategoryInfo {
	const shown = segments.slice(-SEGMENT_LIMIT).map(({ category: _c, ...segment }) => segment);
	const hidden = segments.slice(0, Math.max(0, segments.length - SEGMENT_LIMIT));
	return {
		id,
		tokens,
		percent: base > 0 ? (tokens / base) * 100 : 0,
		segments: shown,
		...(hidden.length
			? { omitted: { count: hidden.length, tokens: hidden.reduce((sum, s) => sum + s.tokens, 0) } }
			: {}),
	};
}

/**
 * 分项合计 → 快照。有真实用量时各类按同一比例缩放，使分项之和等于真实总量（取整误差并进最大的一类）；
 * 窗口已知时再补「自动压缩预留」和「空闲」两项。
 */
export function summarize(segments: readonly MeasuredSegment[], totals: BreakdownTotals): ContextBreakdown {
	const estimated = segments.reduce((sum, s) => sum + s.tokens, 0);
	const calibrated = totals.tokens !== null && estimated > 0;
	const scale = calibrated && totals.tokens !== null ? totals.tokens / estimated : 1;
	const scaled = segments.map((s) => ({ ...s, tokens: Math.round(s.tokens * scale) }));
	const used = calibrated && totals.tokens !== null ? totals.tokens : estimated;
	const sums = new Map<ContextCategoryId, number>();
	for (const s of segments) sums.set(s.category, (sums.get(s.category) ?? 0) + s.tokens * scale);
	const rounded = new Map([...sums].map(([id, value]) => [id, Math.round(value)]));
	const largest = [...rounded].sort((a, b) => b[1] - a[1])[0];
	if (largest) rounded.set(largest[0], largest[1] + used - [...rounded.values()].reduce((a, b) => a + b, 0));
	const window = totals.contextWindow;
	if (window) {
		const reserve = Math.min(totals.reserve, Math.max(0, window - used));
		rounded.set("reserve", reserve);
		rounded.set("free", Math.max(0, window - used - reserve));
	}
	const base = window || used;
	const categories = CONTEXT_CATEGORY_IDS.filter((id) => rounded.has(id)).map((id) =>
		category(
			id,
			rounded.get(id) ?? 0,
			scaled.filter((s) => s.category === id),
			base,
		),
	);
	return { contextWindow: window, usedTokens: used, estimatedTokens: estimated, calibrated, categories };
}

/**
 * 按会话算上下文构成。系统提示词、工具声明、记忆在会话空闲时重算，运行中沿用上一次；
 * 对话消息按对象缓存估算，每次只算新增的消息。原文只在 segment() 里按段取，并按 redactRecall 脱敏。
 */
export class ContextBreakdownReader {
	private readonly fixed = new WeakMap<object, MeasuredSegment[]>();
	private readonly measured = new WeakMap<object, Measure>();

	constructor(private readonly injections: ContextInjections) {}

	breakdown(session: BreakdownSession): ContextBreakdown {
		const trusted = session.settingsManager.isProjectTrusted();
		let fixed = this.fixed.get(session);
		if (!fixed || !session.isStreaming) {
			fixed = fixedSegments(this.source(session)).map((s) => this.measure(s, trusted));
			this.fixed.set(session, fixed);
		}
		const conversation = conversationSegments(session.messages).map((s) => this.measure(s, trusted));
		const usage = session.getContextUsage();
		const compaction = session.settingsManager.getCompactionSettings(session.model);
		return summarize([...fixed, ...conversation], {
			tokens: usage?.tokens ?? null,
			contextWindow: usage?.contextWindow ?? session.model?.contextWindow ?? null,
			reserve: compaction.enabled ? compaction.reserveTokens : 0,
		});
	}

	segment(session: BreakdownSession, id: string): ContextSegmentText {
		const all = id.startsWith("msg:")
			? conversationSegments(session.messages)
			: fixedSegments(this.source(session));
		const found = all.find((s) => s.id === id);
		if (!found) throw new Error(`Context segment changed or missing: ${id}`);
		if (found.category === "memory" && !session.settingsManager.isProjectTrusted())
			return { text: "", images: [], withheld: true, truncated: false };
		return boundedSegment(redactRecall(found.text()), found.images?.() ?? []);
	}

	private source(session: BreakdownSession) {
		const active = new Set(session.getActiveToolNames());
		return {
			messages: session.messages,
			systemPrompt: session.systemPrompt,
			tools: session.getAllTools().filter((tool) => active.has(tool.name)),
			memory: this.injections.memoryBlock(session.sessionManager),
		};
	}

	private measure(raw: RawSegment, trusted: boolean): MeasuredSegment {
		const cached = raw.ref ? this.measured.get(raw.ref) : undefined;
		const value = cached ?? this.estimate(raw);
		if (raw.ref && !cached) this.measured.set(raw.ref, value);
		const label = raw.category === "memory" && !trusted ? "" : value.label;
		const images = value.images ? { images: value.images } : {};
		return { id: raw.id, kind: raw.kind, category: raw.category, label, tokens: value.tokens, ...images };
	}

	private estimate(raw: RawSegment): Measure {
		const text = raw.text();
		const images = raw.images?.().length ?? 0;
		return {
			tokens: estimateSegmentTokens(text) + images * IMAGE_FULL_TOKENS,
			label: raw.kind === "file" ? raw.label : clip(raw.label || text),
			images,
		};
	}
}

function boundedSegment(text: string, images: ImageInput[]): ContextSegmentText {
	let truncated = text.length > SEGMENT_TEXT_LIMIT;
	let textLimit = Math.min(text.length, SEGMENT_TEXT_LIMIT);
	const last = text.charCodeAt(textLimit - 1);
	if (truncated && last >= 0xd800 && last <= 0xdbff) textLimit--;
	const visible: ImageInput[] = [];
	let imageChars = 0;
	for (const image of images) {
		const exceedsLimit =
			visible.length >= SEGMENT_IMAGE_COUNT_LIMIT || imageChars + image.data.length > SEGMENT_IMAGE_LIMIT;
		if (exceedsLimit) {
			truncated = true;
			break;
		}
		visible.push(image);
		imageChars += image.data.length;
	}
	return { text: text.slice(0, textLimit), images: visible, withheld: false, truncated };
}
