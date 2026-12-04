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
	const rebuildCum = () => {
		for (let i = 0; i < n; i++) {
			const info = parts[i];
			if (!info) continue;
			const level = resolveLevel(info, decisions);
			levels[i] = level;
			cum[i + 1] = (cum[i] ?? 0) + tokensForLevel(info, level);
		}
	};

	const protIdx = new Set<number>();
	for (let i = zoneStartIdx(n, cum, config.protectionTokens); i < n; i++) protIdx.add(i);
	let lastErr = -1;
	for (let i = 0; i < n; i++) {
		if (parts[i]?.isError === true) lastErr = i;
	}
	if (lastErr >= 0) protIdx.add(lastErr);

	const wireTokens0 = n > 0 ? (cum[n] ?? 0) : 0;
	const offset = ctx.usageTokens != null ? Math.max(0, ctx.usageTokens - wireTokens0) : 0;
	const pct =
		ctx.usageTokens != null
			? (ctx.usageTokens / ctx.windowTokens) * 100
			: (wireTokens0 / ctx.windowTokens) * 100;

	let tier = 0;
	if (pct >= config.tiers.snip) tier = 1;
	if (pct >= config.tiers.prune) tier = 2;

	let snipped = 0;
	let pruned = 0;

	const applyBatch = (targetPct: number, level: EvapLevel): void => {
		let tok = cum[n] ?? 0;
		for (let i = 0; i < n; i++) {
			if (((tok + offset) / ctx.windowTokens) * 100 < targetPct) break;
			const info = parts[i];
			if (!info || protIdx.has(i) || info.pinned === true) continue;
			if (level === "snip") {
				if (levels[i] === undefined || levels[i] !== "full") continue;
				let target: ResolvedLevel | null = null;
				if (info.cls === "read" && info.tSnip < info.tFull) target = "snip";
				else if (
					(info.cls === "command" || info.cls === "external") &&
					info.bytes > config.headTailThreshold &&
					info.tSnip < info.tFull
				)
					target = "snip";
				else if (info.cls === "userText" && info.tFold < info.tFull) target = "snip";
				if (!target) continue;
				tok -= tokensForLevel(info, "full") - tokensForLevel(info, target);
				raiseDecision(decisions, info.key, "snip");
				snipped++;
			} else {
				if (levels[i] === "stub") continue;
				if (info.cls !== "image" && !isToolResultCls(info.cls)) continue;
				if (!stubbableNow(info, config)) continue;
				tok -= tokensForLevel(info, levels[i] ?? "full") - info.tStub;
				raiseDecision(decisions, info.key, "stub");
				pruned++;
			}
		}
	};

	if (tier === 2) {
		applyBatch(config.tiers.snip - HYSTERESIS_PCT, "snip");
		rebuildCum();
		applyBatch(config.tiers.prune - HYSTERESIS_PCT, "stub");
		rebuildCum();
		if (config.trimAssistantText) {
			let tok = cum[n] ?? 0;
			for (let i = 0; i < n; i++) {
				if (((tok + offset) / ctx.windowTokens) * 100 < config.tiers.prune - HYSTERESIS_PCT) break;
				const info = parts[i];
				if (
					info?.cls !== "assistantText" ||
					levels[i] === undefined ||
					levels[i] !== "full" ||
					protIdx.has(i)
				)
					continue;
				if (info.tTrim >= info.tFull) continue;
				tok -= info.tFull - info.tTrim;
				raiseDecision(decisions, info.key, "snip");
				snipped++;
			}
			rebuildCum();
		}
	} else if (tier === 1) {
		applyBatch(config.tiers.snip - HYSTERESIS_PCT, "snip");
		rebuildCum();
	}

	if ((((cum[n] ?? 0) + offset) / ctx.windowTokens) * 100 >= config.tiers.summarize) {
		tier = 3;
	}

	const messages2 = rebuildWire(messages, parts, decisions, config);

	const wireEstTokens = n > 0 ? (cum[n] ?? 0) : 0;
	const batch: EvapBatchInfo = {
		tier,
		usagePct: pct,
		wireEstTokens,
		snipped,
		pruned,
		savedEstTokens: n > 0 ? (rawCum[n] ?? 0) - (cum[n] ?? 0) : 0,
		cacheHits,
		mapSize: decisions.size,
	};
	return { messages: messages2, batch };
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
