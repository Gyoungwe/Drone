import type { CompactionResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompactionBudgetOptions, CompactionPreparation } from "./budget.ts";

export const COMPACTION_GUARD_ENTRY = "drone-compaction-guard" as const;

export const DEFAULT_MIN_REDUCTION_RATIO = 0.1;
export const DEFAULT_MIN_REDUCTION_TOKENS = 2_048;
export const DEFAULT_MIN_MESSAGES = 2;
export const MAX_BACKOFF_TURNS = 8;

export type CompactionSkipReason = "low_yield" | "backoff_active" | "no_progress";

export interface CompactionGuardEntryData {
	action: "skipped";
	reason: CompactionSkipReason;
	tokensBefore: number;
	tokensAfter?: number;
	contextWindow: number;
	backoffRemaining: number;
	consecutiveNoProgress?: number;
	timestamp: number;
}

export interface CompactionGuardState {
	sessionId: string;
	modelKey: string;
	turnsSinceCompaction: number;
	backoffRemaining: number;
	consecutiveNoProgress: number;
	lastCompactionTokensBefore: number | null;
	lastCompactionTokensAfter: number | null;
	pendingAutoCompact: boolean;
	activeAutoCompact: boolean;
}

export type BoundedCompactRunner = (
	preparation: CompactionPreparation,
	ctx: ExtensionContext,
	signal: AbortSignal,
	customInstructions?: string,
) => Promise<CompactionResult | undefined>;

export interface CompactionGuardOptions {
	budget?: CompactionBudgetOptions;
	maxItemChars?: number;
	maxTotalChars?: number;
	minSummaryTokens?: number;
	minMessages?: number;
	minReductionRatio?: number;
	minReductionTokens?: number;
	autoCompactEnabled?: () => boolean;
	runBoundedCompact?: BoundedCompactRunner;
	now?: () => number;
}

export function createCompactionGuardState(): CompactionGuardState {
	return {
		sessionId: "",
		modelKey: "",
		turnsSinceCompaction: 0,
		backoffRemaining: 0,
		consecutiveNoProgress: 0,
		lastCompactionTokensBefore: null,
		lastCompactionTokensAfter: null,
		pendingAutoCompact: false,
		activeAutoCompact: false,
	};
}

/** Exponential step backoff: 2 -> 4 -> 8 turns. */
export function nextBackoffTurns(consecutiveNoProgress: number): number {
	const step = Math.max(1, Math.floor(consecutiveNoProgress));
	return Math.min(MAX_BACKOFF_TURNS, 2 ** step);
}

/** Determine whether a compaction achieved meaningful context reduction. */
export function isEffectiveCompaction(
	tokensBefore: number,
	tokensAfter: number,
	minReductionRatio = DEFAULT_MIN_REDUCTION_RATIO,
	minReductionTokens = DEFAULT_MIN_REDUCTION_TOKENS,
): boolean {
	if (!Number.isFinite(tokensBefore) || tokensBefore <= 0) return true;
	if (!Number.isFinite(tokensAfter) || tokensAfter < 0) return true;
	const saved = tokensBefore - tokensAfter;
	return saved >= minReductionTokens || saved / tokensBefore >= minReductionRatio;
}

export function modelKeyOf(ctx: ExtensionContext): string {
	const model = ctx.model;
	if (!model) return "";
	return `${model.provider}/${model.id}:${model.contextWindow}`;
}

export function syncModelAndResetIfChanged(state: CompactionGuardState, ctx: ExtensionContext): void {
	const nextKey = modelKeyOf(ctx);
	if (nextKey && state.modelKey && nextKey !== state.modelKey) {
		state.backoffRemaining = 0;
		state.consecutiveNoProgress = 0;
	}
	if (nextKey) state.modelKey = nextKey;
}
