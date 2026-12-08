import {
	type CompactionResult,
	compact,
	type ExtensionAPI,
	type ExtensionContext,
	estimateTokens,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
	type SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import {
	type BoundCompactionStats,
	boundCompactionMessages,
	buildBoundedCompactionInstructions,
	type CompactionPreparation,
	computePercentageCompactionBudget,
	DEFAULT_MAX_ITEM_CHARS,
	DEFAULT_MAX_TOTAL_CHARS,
	DEFAULT_MIN_SUMMARY_TOKENS,
	estimatePreparationInputTokens,
} from "./budget.ts";
import {
	COMPACTION_GUARD_ENTRY,
	type CompactionGuardEntryData,
	type CompactionGuardOptions,
	type CompactionGuardState,
	createCompactionGuardState,
	DEFAULT_MIN_MESSAGES,
	DEFAULT_MIN_REDUCTION_RATIO,
	DEFAULT_MIN_REDUCTION_TOKENS,
	isEffectiveCompaction,
	modelKeyOf,
	nextBackoffTurns,
	syncModelAndResetIfChanged,
} from "./state.ts";

function readUsageTokens(ctx: ExtensionContext): number | null {
	const usage = ctx.getContextUsage?.();
	const tokens = usage?.tokens;
	return typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0 ? tokens : null;
}

function estimateTokensAfterCompaction(event: SessionCompactEvent, ctx: ExtensionContext): number {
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
		if (entry?.type === "message") {
			keptTokens += estimateTokens(entry.message);
		}
	}
	return keptTokens;
}

function normalizeHeaders(
	headers: Record<string, string | null> | undefined,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const clean: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value === "string") clean[key] = value;
	}
	return Object.keys(clean).length > 0 ? clean : undefined;
}

async function defaultRunBoundedCompact(
	preparation: CompactionPreparation,
	ctx: ExtensionContext,
	signal: AbortSignal,
	customInstructions?: string,
): Promise<CompactionResult | undefined> {
	const model = ctx.model;
	const registry = ctx.modelRegistry;
	if (!model || !registry || typeof registry.getApiKeyAndHeaders !== "function") {
		return undefined;
	}
	const auth = await registry.getApiKeyAndHeaders(model);
	if (!auth.ok) return undefined;
	const headers = normalizeHeaders(auth.headers);
	if (!auth.apiKey && !headers) return undefined;
	return compact(preparation, model, auth.apiKey, headers, customInstructions, signal);
}

function appendSkipEntry(pi: ExtensionAPI, data: Omit<CompactionGuardEntryData, "action">): void {
	pi.appendEntry(COMPACTION_GUARD_ENTRY, {
		action: "skipped",
		...data,
	} satisfies CompactionGuardEntryData);
}

function boundPreparation(
	preparation: CompactionPreparation,
	maxItemChars: number,
	maxTotalChars: number,
): { preparation: CompactionPreparation; stats: BoundCompactionStats } {
	const history = boundCompactionMessages(preparation.messagesToSummarize, { maxItemChars, maxTotalChars });
	const remainingForPrefix = Math.max(maxItemChars, maxTotalChars - history.boundedChars);
	const prefix = boundCompactionMessages(preparation.turnPrefixMessages, {
		maxItemChars,
		maxTotalChars: remainingForPrefix,
	});
	const stats: BoundCompactionStats = {
		truncatedItems: history.truncatedItems + prefix.truncatedItems,
		droppedItems: history.droppedItems + prefix.droppedItems,
		originalChars: history.originalChars + prefix.originalChars,
		boundedChars: history.boundedChars + prefix.boundedChars,
	};
	return {
		preparation: {
			...preparation,
			messagesToSummarize: history.messages,
			turnPrefixMessages: prefix.messages,
		},
		stats,
	};
}

function handleTurnEnd(
	pi: ExtensionAPI,
	state: CompactionGuardState,
	ctx: ExtensionContext,
	options: CompactionGuardOptions,
): void {
	syncModelAndResetIfChanged(state, ctx);
	state.turnsSinceCompaction += 1;
	const autoEnabled = options.autoCompactEnabled ? options.autoCompactEnabled() : true;
	if (!autoEnabled || state.pendingAutoCompact) return;

	const contextWindow = ctx.model?.contextWindow ?? 0;
	const budget = computePercentageCompactionBudget(contextWindow, options.budget);
	const tokens = readUsageTokens(ctx);
	if (!budget.valid || tokens === null || tokens < budget.triggerTokens) {
		if (state.backoffRemaining > 0) state.backoffRemaining -= 1;
		return;
	}

	if (state.backoffRemaining > 0) {
		state.backoffRemaining -= 1;
		const now = options.now ?? Date.now;
		appendSkipEntry(pi, {
			reason: "backoff_active",
			tokensBefore: tokens,
			contextWindow: budget.contextWindow,
			backoffRemaining: state.backoffRemaining,
			consecutiveNoProgress: state.consecutiveNoProgress,
			timestamp: now(),
		});
		return;
	}

	state.pendingAutoCompact = true;
	ctx.compact({
		onComplete: () => {
			state.pendingAutoCompact = false;
		},
		onError: () => {
			state.pendingAutoCompact = false;
			state.activeAutoCompact = false;
		},
	});
}

async function handleBeforeCompact(
	pi: ExtensionAPI,
	state: CompactionGuardState,
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	options: CompactionGuardOptions,
): Promise<SessionBeforeCompactResult | undefined> {
	syncModelAndResetIfChanged(state, ctx);
	const isTriggeredByGuard = state.pendingAutoCompact && !event.customInstructions?.trim();
	state.pendingAutoCompact = false;
	const isManual =
		(event.reason === "manual" && !isTriggeredByGuard) || Boolean(event.customInstructions?.trim());
	state.activeAutoCompact = !isManual;

	const now = options.now ?? Date.now;
	const contextWindow = ctx.model?.contextWindow ?? 0;

	if (isManual) {
		state.backoffRemaining = 0;
		state.consecutiveNoProgress = 0;
	} else {
		const skipResult = checkAutoSkip(pi, state, event, contextWindow, options, now);
		if (skipResult) {
			state.activeAutoCompact = false;
			return skipResult;
		}
	}

	state.lastCompactionTokensBefore = event.preparation.tokensBefore;
	return maybeRunBoundedCompact(event, ctx, options);
}

function checkAutoSkip(
	pi: ExtensionAPI,
	state: CompactionGuardState,
	event: SessionBeforeCompactEvent,
	contextWindow: number,
	options: CompactionGuardOptions,
	now: () => number,
): SessionBeforeCompactResult | undefined {
	if (event.reason !== "overflow" && state.backoffRemaining > 0) {
		appendSkipEntry(pi, {
			reason: "backoff_active",
			tokensBefore: event.preparation.tokensBefore,
			contextWindow,
			backoffRemaining: state.backoffRemaining,
			consecutiveNoProgress: state.consecutiveNoProgress,
			timestamp: now(),
		});
		return { cancel: true };
	}

	const minMessages = options.minMessages ?? DEFAULT_MIN_MESSAGES;
	const minSummaryTokens = options.minSummaryTokens ?? DEFAULT_MIN_SUMMARY_TOKENS;
	const messageCount =
		event.preparation.messagesToSummarize.length + event.preparation.turnPrefixMessages.length;
	const inputTokens = estimatePreparationInputTokens(event.preparation);
	const isLowYield =
		messageCount === 0 ||
		(event.reason !== "overflow" && (messageCount < minMessages || inputTokens < minSummaryTokens));

	if (isLowYield) {
		state.consecutiveNoProgress += 1;
		state.backoffRemaining = nextBackoffTurns(state.consecutiveNoProgress);
		appendSkipEntry(pi, {
			reason: "low_yield",
			tokensBefore: event.preparation.tokensBefore,
			contextWindow,
			backoffRemaining: state.backoffRemaining,
			consecutiveNoProgress: state.consecutiveNoProgress,
			timestamp: now(),
		});
		return { cancel: true };
	}
	return undefined;
}

async function maybeRunBoundedCompact(
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	options: CompactionGuardOptions,
): Promise<SessionBeforeCompactResult | undefined> {
	const maxItemChars = options.maxItemChars ?? DEFAULT_MAX_ITEM_CHARS;
	const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
	const { preparation: boundedPrep, stats } = boundPreparation(
		event.preparation,
		maxItemChars,
		maxTotalChars,
	);
	if (stats.truncatedItems === 0 && stats.droppedItems === 0) {
		return undefined;
	}
	const instructions = buildBoundedCompactionInstructions(event.customInstructions, stats);
	const runner = options.runBoundedCompact ?? defaultRunBoundedCompact;
	try {
		const compaction = await runner(boundedPrep, ctx, event.signal, instructions);
		return compaction ? { compaction } : undefined;
	} catch (err) {
		if (event.signal.aborted) throw err;
		return undefined;
	}
}

function handleSessionCompact(
	pi: ExtensionAPI,
	state: CompactionGuardState,
	event: SessionCompactEvent,
	ctx: ExtensionContext,
	options: CompactionGuardOptions,
): void {
	const tokensBefore = event.compactionEntry.tokensBefore ?? state.lastCompactionTokensBefore ?? 0;
	const tokensAfter = estimateTokensAfterCompaction(event, ctx);
	const wasAuto = event.reason !== "manual" || state.activeAutoCompact;
	state.turnsSinceCompaction = 0;
	state.pendingAutoCompact = false;
	state.activeAutoCompact = false;
	state.lastCompactionTokensBefore = tokensBefore;
	state.lastCompactionTokensAfter = tokensAfter;

	if (!wasAuto) {
		state.consecutiveNoProgress = 0;
		state.backoffRemaining = 0;
		return;
	}

	const minRatio = options.minReductionRatio ?? DEFAULT_MIN_REDUCTION_RATIO;
	const minTokens = options.minReductionTokens ?? DEFAULT_MIN_REDUCTION_TOKENS;
	if (isEffectiveCompaction(tokensBefore, tokensAfter, minRatio, minTokens)) {
		state.consecutiveNoProgress = 0;
		state.backoffRemaining = 0;
		return;
	}

	state.consecutiveNoProgress += 1;
	state.backoffRemaining = nextBackoffTurns(state.consecutiveNoProgress);
	const now = options.now ?? Date.now;
	appendSkipEntry(pi, {
		reason: "no_progress",
		tokensBefore,
		tokensAfter,
		contextWindow: ctx.model?.contextWindow ?? 0,
		backoffRemaining: state.backoffRemaining,
		consecutiveNoProgress: state.consecutiveNoProgress,
		timestamp: now(),
	});
}

/**
 * Registers percentage-based compaction triggering, bounded summarization input
 * guarding, and automatic no-progress backoff with structured skip records.
 */
export function registerCompactionGuard(pi: ExtensionAPI, options: CompactionGuardOptions = {}): void {
	let state = createCompactionGuardState();

	pi.on("session_start", (_event, ctx) => {
		state = createCompactionGuardState();
		state.sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
		state.modelKey = modelKeyOf(ctx);
	});

	pi.on("session_shutdown", () => {
		state = createCompactionGuardState();
	});

	pi.on("model_select", (_event, ctx) => {
		syncModelAndResetIfChanged(state, ctx);
	});

	pi.on("turn_end", (_event, ctx) => {
		handleTurnEnd(pi, state, ctx, options);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		return handleBeforeCompact(pi, state, event, ctx, options);
	});

	pi.on("session_compact", (event, ctx) => {
		handleSessionCompact(pi, state, event, ctx, options);
	});
}
