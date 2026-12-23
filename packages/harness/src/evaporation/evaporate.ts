import { extractParts, isToolResultCls } from "./extract.ts";
import { rebuildWire } from "./render.ts";
import type {
	EvapBatchInfo,
	EvapConfig,
	EvapDecisionMap,
	EvapLevel,
	EvapPartInfo,
	EvapPartView,
	EvapState,
	EvapWireMessage,
} from "./types.ts";

/** Tier 内 hysteresis 缓冲：跨线触发后处理到「触发线 − 5%」或候选耗尽 */
const HYSTERESIS_PCT = 5;
/** 最近 2 轮读过的 Markdown 报告优先保护，避免过早蒸发 */
const RECENT_MD_PROTECT_TURNS = 2;

type ResolvedLevel = "full" | EvapLevel;

function resolveLevel(info: EvapPartInfo, decisions: EvapDecisionMap): ResolvedLevel {
	const d = decisions.get(info.key);
	return d ? d.level : "full";
}

function tokensForLevel(info: EvapPartInfo, level: ResolvedLevel): number {
	switch (level) {
		case "snip":
			if (info.cls === "userText") return info.tFold;
			if (info.cls === "assistantText") return info.tTrim;
			return info.tSnip;
		case "stub":
			return info.tStub;
		default:
			return info.tFull;
	}
}

function raiseDecision(decisions: EvapDecisionMap, key: string, level: EvapLevel): void {
	const d = decisions.get(key);
	if (!d) decisions.set(key, { level });
	else if (level === "stub" && d.level === "snip") d.level = "stub";
}

function zoneStartIdx(n: number, cum: Float64Array, window: number): number {
	const zoneStartTok = Math.max(0, (cum[n] ?? 0) - window);
	let lo = 0;
	let hi = n;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((cum[mid + 1] ?? 0) > zoneStartTok) hi = mid;
		else lo = mid + 1;
	}
	return lo;
}

function stubbableNow(info: EvapPartInfo, config: EvapConfig): boolean {
	if (info.cls === "image") return true;
	if (!info.stubbable) return false;
	if (info.cls === "editWrite") return info.bytes > config.headTailThreshold && info.tStub < info.tFull;
	if (config.tier2Scope === "gt4k" && info.bytes <= config.headTailThreshold) return false;
	return info.tStub < info.tFull;
}

export interface EvapCallContext {
	windowTokens: number;
	usageTokens: number | null;
}

export interface EvapResult {
	messages: EvapWireMessage[];
	batch: EvapBatchInfo;
}

/**
 * 蒸发一次 context 钩子的 wire。
 * 无蒸发时返回原数组引用；有蒸发时返回新数组，决策在 `state.decisions` 原地单调升级。
 */
interface EvapPassContext {
	parts: EvapPartInfo[];
	levels: ResolvedLevel[];
	decisions: EvapState["decisions"];
	protIdx: Set<number>;
	cum: Float64Array;
	config: EvapConfig;
	windowTokens: number;
	offset: number;
}

function rebuildCumulative(ctx: EvapPassContext): void {
	for (let i = 0; i < ctx.parts.length; i++) {
		const info = ctx.parts[i];
		if (!info) continue;
		const level = resolveLevel(info, ctx.decisions);
		ctx.levels[i] = level;
		ctx.cum[i + 1] = (ctx.cum[i] ?? 0) + tokensForLevel(info, level);
	}
}

function applyEvapBatch(ctx: EvapPassContext, targetPct: number, level: EvapLevel): number {
	const n = ctx.parts.length;
	let tok = ctx.cum[n] ?? 0;
	let count = 0;
	for (let i = 0; i < n; i++) {
		if (((tok + ctx.offset) / ctx.windowTokens) * 100 < targetPct) break;
		const info = ctx.parts[i];
		if (!info || ctx.protIdx.has(i) || info.pinned === true) continue;
		if (level === "snip") {
			if (ctx.levels[i] !== "full") continue;
			const canSnip =
				(info.cls === "read" && info.tSnip < info.tFull) ||
				((info.cls === "command" || info.cls === "external") &&
					info.bytes > ctx.config.headTailThreshold &&
					info.tSnip < info.tFull) ||
				(info.cls === "userText" && info.tFold < info.tFull);
			if (!canSnip) continue;
			tok -= tokensForLevel(info, "full") - tokensForLevel(info, "snip");
			raiseDecision(ctx.decisions, info.key, "snip");
			count++;
		} else {
			if (ctx.levels[i] === "stub") continue;
			if (info.cls !== "image" && !isToolResultCls(info.cls)) continue;
			if (!stubbableNow(info, ctx.config)) continue;
			tok -= tokensForLevel(info, ctx.levels[i] ?? "full") - info.tStub;
			raiseDecision(ctx.decisions, info.key, "stub");
			count++;
		}
	}
	return count;
}

function trimAssistantParts(ctx: EvapPassContext, targetPct: number): number {
	const n = ctx.parts.length;
	let tok = ctx.cum[n] ?? 0;
	let count = 0;
	for (let i = 0; i < n; i++) {
		if (((tok + ctx.offset) / ctx.windowTokens) * 100 < targetPct) break;
		const info = ctx.parts[i];
		if (info?.cls !== "assistantText" || ctx.levels[i] !== "full" || ctx.protIdx.has(i)) continue;
		if (info.tTrim >= info.tFull) continue;
		tok -= info.tFull - info.tTrim;
		raiseDecision(ctx.decisions, info.key, "snip");
		count++;
	}
	return count;
}

function buildProtectedSet(parts: EvapPartInfo[], cum: Float64Array, protectionTokens: number): Set<number> {
	const protIdx = new Set<number>();
	for (let i = zoneStartIdx(parts.length, cum, protectionTokens); i < parts.length; i++) protIdx.add(i);
	let lastErr = -1;
	let maxTurn = 0;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (!part) continue;
		if (part.isError === true) lastErr = i;
		if (typeof part.turnIndex === "number" && part.turnIndex > maxTurn) maxTurn = part.turnIndex;
	}
	if (lastErr >= 0) protIdx.add(lastErr);
	const recentMdFloor = maxTurn - RECENT_MD_PROTECT_TURNS;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (part?.cls === "read" && part.isMarkdownRead === true && (part.turnIndex ?? 0) > recentMdFloor) {
			protIdx.add(i);
		}
	}
	return protIdx;
}

export function evaporateWire(
	messages: EvapWireMessage[],
	state: EvapState,
	config: EvapConfig,
	ctx: EvapCallContext,
): EvapResult {
	const parts = extractParts(messages, config);
	const n = parts.length;
	const decisions = state.decisions;
	const cum = new Float64Array(n + 1);
	const rawCum = new Float64Array(n + 1);
	let cacheHits = 0;
	const levels: ResolvedLevel[] = new Array(n);
	for (let i = 0; i < n; i++) {
		const info = parts[i];
		if (!info) continue;
		const level = resolveLevel(info, decisions);
		levels[i] = level;
		if (level !== "full") cacheHits++;
		cum[i + 1] = (cum[i] ?? 0) + tokensForLevel(info, level);
		rawCum[i + 1] = (rawCum[i] ?? 0) + info.tFull;
	}
	const protIdx = buildProtectedSet(parts, cum, config.protectionTokens);
	const wireTokens0 = n > 0 ? (cum[n] ?? 0) : 0;
	const offset = ctx.usageTokens != null ? Math.max(0, ctx.usageTokens - wireTokens0) : 0;
	const pct = ((ctx.usageTokens ?? wireTokens0) / ctx.windowTokens) * 100;
	const pass: EvapPassContext = {
		parts,
		levels,
		decisions,
		protIdx,
		cum,
		config,
		windowTokens: ctx.windowTokens,
		offset,
	};

	let tier = pct >= config.tiers.prune ? 2 : pct >= config.tiers.snip ? 1 : 0;
	let snipped = 0;
	let pruned = 0;
	if (tier === 2) {
		snipped += applyEvapBatch(pass, config.tiers.snip - HYSTERESIS_PCT, "snip");
		rebuildCumulative(pass);
		pruned += applyEvapBatch(pass, config.tiers.prune - HYSTERESIS_PCT, "stub");
		rebuildCumulative(pass);
		if (config.trimAssistantText) {
			snipped += trimAssistantParts(pass, config.tiers.prune - HYSTERESIS_PCT);
			rebuildCumulative(pass);
		}
	} else if (tier === 1) {
		snipped += applyEvapBatch(pass, config.tiers.snip - HYSTERESIS_PCT, "snip");
		rebuildCumulative(pass);
	}
	if ((((cum[n] ?? 0) + offset) / ctx.windowTokens) * 100 >= config.tiers.summarize) tier = 3;

	const messages2 = rebuildWire(messages, parts, decisions, config);
	const wireEstTokens = n > 0 ? (cum[n] ?? 0) : 0;
	return {
		messages: messages2,
		batch: {
			tier,
			usagePct: pct,
			wireEstTokens,
			snipped,
			pruned,
			savedEstTokens: n > 0 ? (rawCum[n] ?? 0) - (cum[n] ?? 0) : 0,
			cacheHits,
			mapSize: decisions.size,
		},
	};
}

/** wire + 状态 → part 视图（与 evaporateWire 内部同源提取，顺序稳定） */
export function inspectParts(
	messages: EvapWireMessage[],
	state: EvapState,
	config: EvapConfig,
): EvapPartView[] {
	const parts = extractParts(messages, config);
	const out: EvapPartView[] = [];
	for (const info of parts) {
		const level = resolveLevel(info, state.decisions);
		out.push({
			cls: info.cls,
			key: info.key,
			toolCallId: info.toolCallId,
			isError: info.isError,
			level,
			tokens: tokensForLevel(info, level),
			tFull: info.tFull,
			tSnip: info.tSnip,
			tStub: info.tStub,
			bytes: info.bytes,
			messageIndex: info.messageIndex,
		});
	}
	return out;
}
