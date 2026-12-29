export const FAST_MODEL_GUIDANCE_ENTRY = "drone-fast-model-guidance" as const;
export const DEFAULT_MIN_CONSECUTIVE_TOOL_TURNS = 4;
export const DEFAULT_LOW_CACHE_HIT_RATIO = 0.4;
export const DEFAULT_HIGH_LATENCY_MS = 15_000;
export const DEFAULT_GUIDANCE_COOLDOWN_TURNS = 8;

export interface FastModelCandidate {
	readonly provider: string;
	readonly modelId: string;
	readonly label: string;
	readonly reason: string;
}

export const DEFAULT_FAST_HIGH_CACHE_MODELS: readonly FastModelCandidate[] = [
	{
		provider: "deepseek",
		modelId: "deepseek-flash",
		label: "DeepSeek Flash",
		reason: "High deterministic prefix cache hits (~98%) with 1-3s tool turns",
	},
	{
		provider: "google-ai-ultra",
		modelId: "gemini-helium",
		label: "Gemini Helium",
		reason: "Faster Google Ultra tier suited for iterative tool loops",
	},
	{
		provider: "google-ai-ultra",
		modelId: "gemini-3.5-flash-lite",
		label: "Gemini 3.5 Flash-Lite",
		reason: "Low-latency lightweight Gemini for rapid inspection and shell loops",
	},
];

export type FastModelGuidanceTrigger = "low_cache_hit" | "high_latency";

export interface FastModelTurnSample {
	provider?: string;
	modelId?: string;
	isToolTurn: boolean;
	inputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	prePlusTtftMs?: number;
	timestamp?: number;
}

export interface FastModelGuidancePayload {
	readonly version: 1;
	readonly timestamp: number;
	readonly currentProvider: string;
	readonly currentModelId: string;
	readonly consecutiveToolTurns: number;
	readonly observedCacheHitRatio: number | null;
	readonly avgPrePlusTtftMs: number | null;
	readonly triggers: readonly FastModelGuidanceTrigger[];
	readonly recommendedModels: readonly FastModelCandidate[];
	readonly summary: string;
}

export interface FastModelGuidanceOptions {
	minConsecutiveToolTurns?: number;
	lowCacheHitRatio?: number;
	highLatencyMs?: number;
	cooldownTurns?: number;
	recommendedModels?: readonly FastModelCandidate[];
}

export interface FastModelGuidanceTracker {
	observe(sample: FastModelTurnSample): FastModelGuidancePayload | undefined;
	reset(): void;
}

const FAST_MODEL_ID_RE = /(?:^|[-_/.])(?:flash|lite|helium|mini|haiku)(?:$|[-_/.])/i;

export function isFastHighCacheModel(modelId: string | undefined): boolean {
	return typeof modelId === "string" && FAST_MODEL_ID_RE.test(modelId.trim());
}

const nonNeg = (value: number | undefined): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

interface StreakSample {
	promptTokens: number;
	cacheReadTokens: number;
	prePlusTtftMs: number | null;
}

interface TrackerState {
	activeModelKey: string;
	consecutiveToolTurns: number;
	turnsSinceEmission: number;
	streak: StreakSample[];
}

function summarizeStreak(samples: readonly StreakSample[]) {
	let totalPrompt = 0;
	let totalCacheRead = 0;
	let latencySum = 0;
	let latencyCount = 0;
	for (const item of samples) {
		totalPrompt += item.promptTokens;
		totalCacheRead += item.cacheReadTokens;
		if (item.prePlusTtftMs !== null) {
			latencySum += item.prePlusTtftMs;
			latencyCount += 1;
		}
	}
	return {
		cacheHitRatio: totalPrompt > 0 ? totalCacheRead / totalPrompt : null,
		avgPrePlusTtftMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
	};
}

function buildPayload(
	provider: string,
	modelId: string,
	consecutiveToolTurns: number,
	cacheHitRatio: number | null,
	avgPrePlusTtftMs: number | null,
	triggers: readonly FastModelGuidanceTrigger[],
	catalog: readonly FastModelCandidate[],
	timestamp: number,
): FastModelGuidancePayload {
	const recommendedModels = catalog.filter((item) => item.modelId.toLowerCase() !== modelId.toLowerCase());
	const parts = [
		cacheHitRatio !== null ? `cache hit ${Math.round(cacheHitRatio * 100)}%` : "",
		avgPrePlusTtftMs !== null ? `avg latency ${(avgPrePlusTtftMs / 1000).toFixed(1)}s` : "",
	].filter(Boolean);
	const names = recommendedModels.map((item) => item.modelId).join(", ");
	return {
		version: 1,
		timestamp,
		currentProvider: provider,
		currentModelId: modelId,
		consecutiveToolTurns,
		observedCacheHitRatio: cacheHitRatio,
		avgPrePlusTtftMs,
		triggers,
		recommendedModels,
		summary: `${consecutiveToolTurns} consecutive tool turns on ${modelId}${parts.length ? ` (${parts.join(", ")})` : ""}; consider switching to a fast high-cache model (${names}).`,
	};
}

function observeSample(
	st: TrackerState,
	sample: FastModelTurnSample,
	cfg: {
		minTurns: number;
		lowCache: number;
		highLatency: number;
		cooldownTurns: number;
		catalog: readonly FastModelCandidate[];
	},
): FastModelGuidancePayload | undefined {
	const provider = sample.provider?.trim() ?? "";
	const modelId = sample.modelId?.trim() ?? "";
	const modelKey = `${provider}/${modelId}`;
	if (modelKey !== st.activeModelKey) {
		st.activeModelKey = modelKey;
		st.turnsSinceEmission = Number.POSITIVE_INFINITY;
		st.consecutiveToolTurns = 0;
		st.streak.length = 0;
	}
	st.turnsSinceEmission += 1;
	if (!sample.isToolTurn || !modelId || isFastHighCacheModel(modelId)) {
		if (!sample.isToolTurn) {
			st.consecutiveToolTurns = 0;
			st.streak.length = 0;
		}
		return undefined;
	}
	const cacheRead = nonNeg(sample.cacheReadTokens);
	const promptTokens = nonNeg(sample.inputTokens) + cacheRead + nonNeg(sample.cacheWriteTokens);
	const prePlusTtftMs =
		typeof sample.prePlusTtftMs === "number" &&
		Number.isFinite(sample.prePlusTtftMs) &&
		sample.prePlusTtftMs >= 0
			? sample.prePlusTtftMs
			: null;
	st.consecutiveToolTurns += 1;
	st.streak.push({ promptTokens, cacheReadTokens: cacheRead, prePlusTtftMs });
	if (st.streak.length > cfg.minTurns) st.streak.shift();
	if (st.consecutiveToolTurns < cfg.minTurns || st.turnsSinceEmission < cfg.cooldownTurns) return undefined;

	const { cacheHitRatio, avgPrePlusTtftMs } = summarizeStreak(st.streak);
	const triggers: FastModelGuidanceTrigger[] = [];
	if (cacheHitRatio !== null && cacheHitRatio < cfg.lowCache) triggers.push("low_cache_hit");
	if (avgPrePlusTtftMs !== null && avgPrePlusTtftMs > cfg.highLatency) triggers.push("high_latency");
	if (triggers.length === 0) return undefined;

	const recommendedModels = cfg.catalog.filter(
		(item) => item.modelId.toLowerCase() !== modelId.toLowerCase(),
	);
	if (recommendedModels.length === 0) return undefined;

	st.turnsSinceEmission = 0;
	return buildPayload(
		provider,
		modelId,
		st.consecutiveToolTurns,
		cacheHitRatio,
		avgPrePlusTtftMs,
		triggers,
		recommendedModels,
		sample.timestamp ?? Date.now(),
	);
}

function validPositiveInt(value: number | undefined, fallback: number, min: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.max(min, Math.floor(value))
		: fallback;
}

function validRatio(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1 ? value : fallback;
}

function validPositiveMs(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Pure stateful tracker detecting sustained tool-intensive debugging loops on slow or
 * low-cache-hit models and emitting structured non-intrusive model-switch guidance with cooldown.
 */
export function createFastModelGuidanceTracker(
	options: FastModelGuidanceOptions = {},
): FastModelGuidanceTracker {
	const cfg = {
		minTurns: validPositiveInt(options.minConsecutiveToolTurns, DEFAULT_MIN_CONSECUTIVE_TOOL_TURNS, 2),
		lowCache: validRatio(options.lowCacheHitRatio, DEFAULT_LOW_CACHE_HIT_RATIO),
		highLatency: validPositiveMs(options.highLatencyMs, DEFAULT_HIGH_LATENCY_MS),
		cooldownTurns: validPositiveInt(options.cooldownTurns, DEFAULT_GUIDANCE_COOLDOWN_TURNS, 1),
		catalog: options.recommendedModels ?? DEFAULT_FAST_HIGH_CACHE_MODELS,
	};
	const st: TrackerState = {
		activeModelKey: "",
		consecutiveToolTurns: 0,
		turnsSinceEmission: Number.POSITIVE_INFINITY,
		streak: [],
	};
	return {
		reset() {
			st.activeModelKey = "";
			st.turnsSinceEmission = Number.POSITIVE_INFINITY;
			st.consecutiveToolTurns = 0;
			st.streak.length = 0;
		},
		observe: (sample) => observeSample(st, sample, cfg),
	};
}
