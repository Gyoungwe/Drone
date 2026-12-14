import {
	type CompactionResult,
	type ExtensionAPI,
	type ExtensionContext,
	estimateTokens,
	type SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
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
	compactionHandledInRun: boolean;
	protectedStatePending: boolean;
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
		compactionHandledInRun: false,
		protectedStatePending: false,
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

export function readUsageTokens(ctx: ExtensionContext): number | null {
	const usage = ctx.getContextUsage?.();
	const tokens = usage?.tokens;
	return typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0 ? tokens : null;
}

export function estimateTokensAfterCompaction(event: SessionCompactEvent, ctx: ExtensionContext): number {
	const liveTokens = readUsageTokens(ctx);
	if (liveTokens !== null) return liveTokens;
	const summaryTokens = Math.ceil(event.compactionEntry.summary.length / 4);
	const branch = ctx.sessionManager?.getBranch?.();
	if (!Array.isArray(branch) || branch.length === 0) return summaryTokens;
	const firstKeptId = event.compactionEntry.firstKeptEntryId;
	const startIdx = branch.findIndex((entry) => entry.id === firstKeptId);
	if (startIdx < 0) return summaryTokens;
	let keptTokens = summaryTokens;
	for (let i = startIdx; i < branch.length; i++) {
		const entry = branch[i];
		if (entry?.type === "message") keptTokens += estimateTokens(entry.message);
	}
	return keptTokens;
}

export function normalizeHeaders(
	headers: Record<string, string | null> | undefined,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const clean: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value === "string") clean[key] = value;
	}
	return Object.keys(clean).length > 0 ? clean : undefined;
}

export function appendSkipEntry(pi: ExtensionAPI, data: Omit<CompactionGuardEntryData, "action">): void {
	pi.appendEntry(COMPACTION_GUARD_ENTRY, {
		action: "skipped",
		...data,
	} satisfies CompactionGuardEntryData);
}
