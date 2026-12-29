import {
	type CompactionResult,
	compact,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
	type SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_EVAP_CONFIG } from "@gyoungwe/drone-contracts";
import {
	getBudgetCoordinator,
	modelKeyOf,
	resolveCoordinatedThresholds,
	sampleContextBudget,
} from "../context-budget/sampler.ts";
import {
	buildProtectedStateBlock,
	COMPACTION_STATE_CUSTOM_TYPE,
	checkpointFromBranch,
} from "../prompt/checkpoint-builder.ts";
import { HARNESS_CHECKPOINT_CUSTOM_TYPE } from "../prompt/contract.ts";
import { evaporateCompactionPreparation } from "./boundary-evap.ts";
import {
	boundCompactionPreparation,
	buildBoundedCompactionInstructions,
	type CompactionPreparation,
	DEFAULT_MAX_ITEM_CHARS,
	DEFAULT_MAX_TOTAL_CHARS,
	DEFAULT_MIN_SUMMARY_TOKENS,
	estimatePreparationInputTokens,
} from "./budget.ts";
import { buildCompactionCheckpointInstructions } from "./checkpoint.ts";
import { finalizeCompactionSummary } from "./gaps.ts";
import { extractCompactionIdentifiers, extractUserConstraints } from "./identifiers.ts";
import { queryResearchLedgerSummary } from "./research-ledger-block.ts";
import {
	appendSkipEntry,
	type CompactionGuardOptions,
	type CompactionGuardState,
	createCompactionGuardState,
	DEFAULT_MIN_MESSAGES,
	DEFAULT_MIN_REDUCTION_RATIO,
	DEFAULT_MIN_REDUCTION_TOKENS,
	estimateTokensAfterCompaction,
	isEffectiveCompaction,
	nextBackoffTurns,
	normalizeHeaders,
	syncModelAndResetIfChanged,
} from "./state.ts";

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

function handleAgentSettled(
	pi: ExtensionAPI,
	state: CompactionGuardState,
	aborted: boolean,
	ctx: ExtensionContext,
	options: CompactionGuardOptions,
): void {
	syncModelAndResetIfChanged(state, ctx);
	const handledInRun = state.compactionHandledInRun;
	state.compactionHandledInRun = false;
	if (aborted) return;

	const autoEnabled = options.autoCompactEnabled ? options.autoCompactEnabled() : true;
	const coordinator = getBudgetCoordinator(pi);
	const sessionId = state.sessionId || ctx.sessionManager?.getSessionId?.() || "";
	const evapSession = coordinator.getEvapSession(sessionId);
	const mode = evapSession?.mode ?? "off";
	const evapConfig = evapSession?.config ?? DEFAULT_EVAP_CONFIG;
	const savings = mode === "evaporation" ? coordinator.consumeEvapSavings(sessionId) : undefined;
	const snapshot = sampleContextBudget(ctx, {
		mode,
		evapBudgetTokens: evapConfig.budgetTokens,
		recentEvapSavedTokens: savings?.savedEstTokens,
		budget: options.budget,
	});
	const thresholds = resolveCoordinatedThresholds(snapshot, evapConfig, options.budget);
	const tokens = snapshot.effectiveUsageTokens;

	if (state.backoffRemaining > 0) {
		state.backoffRemaining -= 1;
		if (
			autoEnabled &&
			!handledInRun &&
			thresholds.valid &&
			tokens !== null &&
			tokens >= thresholds.compactionTriggerTokens
		) {
			const now = options.now ?? Date.now;
			appendSkipEntry(pi, {
				reason: "backoff_active",
				tokensBefore: tokens,
				contextWindow: snapshot.effectiveWindowTokens,
				backoffRemaining: state.backoffRemaining,
				consecutiveNoProgress: state.consecutiveNoProgress,
				timestamp: now(),
			});
		}
		return;
	}

	if (!autoEnabled || handledInRun || state.pendingAutoCompact) return;
	if (ctx.isIdle?.() === false || ctx.hasPendingMessages?.() === true) return;
	if (!thresholds.valid || tokens === null || tokens < thresholds.compactionTriggerTokens) return;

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
	state.compactionHandledInRun = true;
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
	return maybeRunBoundedCompact(pi, event, ctx, options);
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
	pi: ExtensionAPI,
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	options: CompactionGuardOptions,
): Promise<SessionBeforeCompactResult | undefined> {
	const maxItemChars = options.maxItemChars ?? DEFAULT_MAX_ITEM_CHARS;
	const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
	const allMessages = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
	const identifiers = extractCompactionIdentifiers(allMessages, event.preparation.previousSummary);
	const constraints = extractUserConstraints(allMessages, event.preparation.previousSummary);
	const boundary = evaporateCompactionPreparation(
		event.preparation,
		ctx.model as { provider?: string; id?: string; api?: string; contextWindow?: number } | undefined,
		options.boundaryEvaporation !== false,
	);
	const { preparation: boundedPrep, stats } = boundCompactionPreparation(
		boundary.preparation,
		maxItemChars,
		maxTotalChars,
	);
	const researchLedgerBlock = await queryResearchLedgerSummary(pi);
	const needsBounded = stats.truncatedItems > 0 || stats.droppedItems > 0 || boundary.evictedCount > 0;
	const hasHardFacts =
		identifiers.values.length > 0 ||
		constraints.length > 0 ||
		Boolean(researchLedgerBlock) ||
		Boolean(event.preparation.previousSummary);
	if (!needsBounded && !hasHardFacts) return undefined;

	const branch = ctx.sessionManager?.getBranch?.() ?? [];
	const activeTools = pi.getActiveTools?.();
	const protectedBlock = buildProtectedStateBlock(
		checkpointFromBranch("", 1, branch, activeTools),
		activeTools,
	);
	const instructions = buildCompactionCheckpointInstructions({
		customInstructions: event.customInstructions,
		boundedNote: buildBoundedCompactionInstructions(undefined, stats),
		protectedStateBlock: protectedBlock,
		researchLedgerBlock,
		identifiers,
		constraints,
	});
	const runner = options.runBoundedCompact ?? defaultRunBoundedCompact;
	try {
		const compaction = await runner(boundedPrep, ctx, event.signal, instructions);
		if (!compaction) return undefined;
		const finalized = finalizeCompactionSummary({
			summary: compaction.summary,
			previousSummary: event.preparation.previousSummary,
			identifiers: identifiers.items,
			constraints,
		});
		return {
			compaction:
				finalized.summary === compaction.summary ? compaction : { ...compaction, summary: finalized.summary },
		};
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
	state.compactionHandledInRun = true;
	state.protectedStatePending = true;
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
		if (state.sessionId) getBudgetCoordinator(pi).clear(state.sessionId);
		state = createCompactionGuardState();
	});

	pi.on("model_select", (_event, ctx) => {
		syncModelAndResetIfChanged(state, ctx);
	});

	pi.on("agent_start", () => {
		state.compactionHandledInRun = false;
	});

	pi.on("turn_end", (_event, ctx) => {
		syncModelAndResetIfChanged(state, ctx);
		state.turnsSinceCompaction += 1;
	});

	pi.on("agent_settled", (event, ctx) => {
		handleAgentSettled(pi, state, Boolean(event?.aborted), ctx, options);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		return handleBeforeCompact(pi, state, event, ctx, options);
	});

	pi.on("session_compact", (event, ctx) => {
		handleSessionCompact(pi, state, event, ctx, options);
	});

	pi.on("session_compact_failed", () => {
		state.pendingAutoCompact = false;
		state.activeAutoCompact = false;
	});

	pi.on("context", (event, ctx) => {
		if (!state.protectedStatePending) return undefined;
		state.protectedStatePending = false;
		const messages = event.messages as unknown as Array<{ role?: string; customType?: string }>;
		const alreadyHasState = messages.some(
			(m) =>
				m.role === "custom" &&
				(m.customType === HARNESS_CHECKPOINT_CUSTOM_TYPE || m.customType === COMPACTION_STATE_CUSTOM_TYPE),
		);
		if (alreadyHasState) return undefined;
		const activeTools = pi.getActiveTools?.();
		const checkpoint = checkpointFromBranch("", 1, ctx.sessionManager?.getBranch?.() ?? [], activeTools);
		const content = buildProtectedStateBlock(checkpoint, activeTools);
		return {
			messages: [
				...event.messages,
				{
					role: "custom" as const,
					customType: COMPACTION_STATE_CUSTOM_TYPE,
					display: false,
					content,
					details: { version: 1, activeTools: checkpoint.activeTools ?? [] },
					timestamp: Date.now(),
				},
			],
		} as { messages: typeof event.messages };
	});
}
