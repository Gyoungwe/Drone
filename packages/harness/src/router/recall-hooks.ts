import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ModelSettings } from "../models/settings.ts";
import {
	type BoolClassifier,
	collectCoarseCandidates,
	RERANK_TOP_K,
	rerankCandidates,
} from "./recall-candidates.ts";
import { recallRequestContext } from "./recall-context.ts";
import { emitTurnOutcomeBackfills } from "./recall-corpus-bridge.ts";
import { createClassifierStopError } from "./recall-errors.ts";
import { runRecallGateEvaluation } from "./recall-gate-eval.ts";

import {
	CONTEXT_RECALL_ENTRY_TYPE,
	formatBoundedRecallBlock,
	inspectTurnMessages,
	resolveDecisionEngine,
} from "./recall-telemetry.ts";
import {
	buildProjectTags,
	doubleScrubRecall,
	type PreTurnRecallResult,
	type RecallDecisionEngine,
	type TurnRecallTrace,
} from "./recall-types.ts";
import {
	type RecallVectorDiagnostics,
	type RecallVectorEmbedder,
	recordRecalledMemoryAccess,
} from "./recall-vector.ts";

export { DECISION_CORPUS_CHANNEL, type DecisionCorpusEvent } from "./recall-corpus-bridge.ts";
export type {
	PreTurnRecallResult,
	RecallCandidateItem,
	RecallCandidatesRequest,
	RecallErrorKind,
	RecallOutcomeEvent,
	TurnRecallTrace,
} from "./recall-types.ts";
export {
	buildProjectTags,
	RECALL_INJECT_MAX_CHARS,
	RECALL_MESSAGE_TYPE,
	RECALL_OUTCOME_CHANNEL,
	VAULT_CANDIDATES_CHANNEL,
} from "./recall-types.ts";

export const RECALL_TIMEOUT_MS = 4_500;
export const LOCAL_RECALL_TIMEOUT_MS = 2_500;
export const LOCAL_RECALL_COLD_START_TIMEOUT_MS = 6_000;
export const PRE_TURN_RECALL_BUDGET_MS = 3_000;
export const LOCAL_RECALL_COLD_START_BUDGET_MS = 7_000;
export const PRE_TURN_RECALL_MIN_STEP_MS = 400;
export const COARSE_RECALL_WARM_BUDGET_MS = 900;
export const COARSE_RECALL_COLD_START_BUDGET_MS = 2_000;

const resolveModelLabel = (settings: ModelSettings): string =>
	settings.jev
		? `${settings.jev.provider}/${settings.jev.resolvedModel ?? settings.jev.model}`
		: "jev-latest";
const doubleScrub = doubleScrubRecall;

function isFirstSessionRecallTurn(branch: readonly unknown[]): boolean {
	for (const raw of branch) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as { type?: unknown; customType?: unknown; message?: { role?: unknown } };
		if (entry.type === "custom" && entry.customType === CONTEXT_RECALL_ENTRY_TYPE) return false;
		if (entry.type === "message" && entry.message?.role === "assistant") return false;
	}
	return true;
}

function parseBoolAnswers(
	questions: Readonly<Record<string, unknown>>,
	answers: Readonly<Record<string, { type?: string; probability?: number }>> | undefined,
): Record<string, { value: boolean; confidence: number }> {
	const out: Record<string, { value: boolean; confidence: number }> = {};
	for (const key of Object.keys(questions)) {
		const answer = answers?.[key];
		if (
			answer?.type !== "bool" ||
			typeof answer.probability !== "number" ||
			!Number.isFinite(answer.probability) ||
			answer.probability < 0 ||
			answer.probability > 1
		)
			continue;
		const value = answer.probability >= 0.5;
		out[key] = { value, confidence: value ? answer.probability : 1 - answer.probability };
	}
	if (Object.keys(out).length === 0) throw new SyntaxError("Invalid classifier response");
	return out;
}

async function createBoolClassifier(
	registry: ModelRegistry,
	settings: ModelSettings,
	coldStart = false,
	callerSignal?: AbortSignal,
): Promise<BoolClassifier | undefined> {
	const ref = settings.jev;
	const model = ref ? registry.findOfType("classifier", ref.provider, ref.model) : undefined;
	const apiKey =
		ref && model ? (ref.apiKey ?? (await registry.getApiKeyForProvider(ref.provider))) : undefined;
	if (!model || !apiKey) return undefined;
	const defaultTimeoutMs =
		resolveDecisionEngine(settings) === "laya-local"
			? coldStart
				? LOCAL_RECALL_COLD_START_TIMEOUT_MS
				: LOCAL_RECALL_TIMEOUT_MS
			: RECALL_TIMEOUT_MS;
	return async (state, questions, timeoutOverrideMs) => {
		if (callerSignal?.aborted) {
			const err = new Error("Classifier aborted");
			err.name = "AbortError";
			throw err;
		}
		const effectiveTimeoutMs =
			timeoutOverrideMs !== undefined ? Math.min(defaultTimeoutMs, timeoutOverrideMs) : defaultTimeoutMs;
		if (!Number.isFinite(effectiveTimeoutMs) || effectiveTimeoutMs <= 0) {
			const err = new Error("Classifier timed out: budget exhausted");
			err.name = "TimeoutError";
			throw err;
		}
		const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
		const signal = callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
		const res = await registry.classify(
			model,
			{ state: { ...state }, questions: { ...questions } },
			{ apiKey, signal },
		);
		if (res.stopReason !== "stop") {
			if (callerSignal?.aborted) {
				const err = new Error("Classifier aborted");
				err.name = "AbortError";
				throw err;
			}
			if (timeoutSignal.aborted) {
				const err = new Error(`Classifier timed out after ${effectiveTimeoutMs}ms`);
				err.name = "TimeoutError";
				throw err;
			}
			throw createClassifierStopError(res.stopReason, (res as { errorMessage?: unknown }).errorMessage);
		}
		return parseBoolAnswers(
			questions,
			res.answers as Readonly<Record<string, { type?: string; probability?: number }>> | undefined,
		);
	};
}

export interface PreTurnRecallOptions {
	readonly budgetMs?: number;
	readonly now?: () => number;
	readonly signal?: AbortSignal;
	readonly embedder?: RecallVectorEmbedder;
	readonly recordMemoryAccess?: (keys: readonly string[]) => Promise<void> | void;
}

function buildPreTurnRecallResult(
	params: {
		readonly projectTags: string;
		readonly engine: RecallDecisionEngine;
		readonly gate: Awaited<ReturnType<typeof runRecallGateEvaluation>>;
		readonly gateTraceId: string;
		readonly emptyTrace: TurnRecallTrace;
	},
	knowledgeCount: number | undefined,
	coarseDiagnostics: RecallVectorDiagnostics | undefined,
	reranked: Awaited<ReturnType<typeof rerankCandidates>>,
): PreTurnRecallResult {
	const degradedMeta = coarseDiagnostics
		? {
				degradedToLexical: coarseDiagnostics.degradedToLexical,
				...(coarseDiagnostics.embeddingUnavailableReason
					? { embeddingUnavailableReason: coarseDiagnostics.embeddingUnavailableReason }
					: {}),
			}
		: undefined;
	const rerankSummary = reranked.summary ? { ...reranked.summary, ...(degradedMeta ?? {}) } : undefined;
	return {
		projectTags: params.projectTags,
		engine: params.engine,
		recallGate: params.gate.recallGate,
		...(knowledgeCount !== undefined ? { knowledgeCount } : {}),
		...(rerankSummary ? { recallRerank: rerankSummary } : {}),
		...(degradedMeta ?? {}),
		...(reranked.selected.length
			? { contextBlock: formatBoundedRecallBlock(reranked.selected, RERANK_TOP_K) }
			: {}),
		trace: {
			gateTraceId: params.gateTraceId,
			rerankTraceId: reranked.traceId,
			injectedCandidates: reranked.selected,
			...(reranked.candidateSlots ? { rerankCandidateSlots: reranked.candidateSlots } : {}),
			userPrompt: params.emptyTrace.userPrompt,
		},
	};
}

async function collectPreTurnCandidates(
	pi: ExtensionAPI,
	params: {
		readonly ctx: ExtensionContext;
		readonly settings: ModelSettings;
		readonly branch: readonly unknown[];
		readonly promptText: string;
		readonly projectTags: string;
		readonly emptyTrace: TurnRecallTrace;
		readonly gateTraceId: string;
		readonly modelLabel: string;
		readonly engine: RecallDecisionEngine;
		readonly gate: Awaited<ReturnType<typeof runRecallGateEvaluation>>;
		readonly classify: BoolClassifier | undefined;
		readonly coarseColdStart: boolean;
		readonly remainingMs: () => number;
		readonly signal?: AbortSignal;
		readonly embedder?: RecallVectorEmbedder;
		readonly recordMemoryAccess?: (keys: readonly string[]) => Promise<void> | void;
	},
): Promise<PreTurnRecallResult> {
	let candidates: Awaited<ReturnType<typeof collectCoarseCandidates>>["candidates"] = [];
	let coarseDiagnostics: RecallVectorDiagnostics | undefined;
	let knowledgeCount = params.gate.knowledgeCount;
	const { needVault, needSessionRecall, needTemporal } = params.gate.decisions;
	if (
		!params.signal?.aborted &&
		(needVault || needSessionRecall || needTemporal) &&
		params.remainingMs() >= PRE_TURN_RECALL_MIN_STEP_MS
	) {
		const coarseCapMs = params.coarseColdStart
			? COARSE_RECALL_COLD_START_BUDGET_MS
			: COARSE_RECALL_WARM_BUDGET_MS;
		const retrieved = await collectCoarseCandidates(
			pi,
			params.branch,
			params.promptText,
			params.gate.decisions,
			Math.min(coarseCapMs, params.remainingMs()),
			{
				...recallRequestContext(params.ctx),
				projectTags: params.projectTags
					.split(",")
					.map((tag) => tag.trim())
					.filter(Boolean),
			},
			{
				includeLocal: needTemporal || needSessionRecall,
				signal: params.signal,
				...(params.embedder ? { embedder: params.embedder } : {}),
			},
		);
		candidates = retrieved.candidates;
		coarseDiagnostics = retrieved.coarseDiagnostics;
		knowledgeCount = retrieved.knowledgeCount ?? knowledgeCount;
	}
	const rerankBudget = params.remainingMs();
	const rerankAllowed = params.settings.jev?.recallRerank !== false;
	const canRerank = !params.signal?.aborted && rerankAllowed && rerankBudget >= PRE_TURN_RECALL_MIN_STEP_MS;
	const reranked = await rerankCandidates(
		pi,
		params.modelLabel,
		params.engine,
		params.classify,
		params.signal?.aborted ? rerankAllowed : canRerank,
		params.promptText,
		candidates,
		canRerank ? rerankBudget : undefined,
		params.signal,
		{ degradedToLexical: coarseDiagnostics?.degradedToLexical },
	);
	if (reranked.selected.length > 0) {
		recordRecalledMemoryAccess(pi, reranked.selected, params.recordMemoryAccess);
	}
	return buildPreTurnRecallResult(params, knowledgeCount, coarseDiagnostics, reranked);
}

/** Pre-turn recall runs cheap scoped candidates before the gate and independently protects Vault access. */
export async function runPreTurnRecall(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settings: ModelSettings,
	promptText: string,
	expandedDomains: Iterable<string>,
	branch: readonly unknown[],
	classifierOverride?: BoolClassifier,
	options?: PreTurnRecallOptions,
): Promise<PreTurnRecallResult> {
	const projectTags = buildProjectTags(ctx.cwd, expandedDomains);
	const emptyTrace: TurnRecallTrace = {
		injectedCandidates: [],
		userPrompt: doubleScrub(promptText, 400),
	};
	if (settings.jev?.recallGate === false || options?.signal?.aborted)
		return { projectTags, trace: emptyTrace };
	const now = options?.now ?? Date.now;
	const engine = resolveDecisionEngine(settings);
	const firstTurn = isFirstSessionRecallTurn(branch);
	const coldStart = engine === "laya-local" && firstTurn;
	const rawBudget =
		options?.budgetMs ?? (coldStart ? LOCAL_RECALL_COLD_START_BUDGET_MS : PRE_TURN_RECALL_BUDGET_MS);
	const budgetMs = Number.isFinite(rawBudget) ? rawBudget : 0;
	const deadline = now() + budgetMs;
	const remainingMs = () => deadline - now();
	const classify =
		budgetMs < PRE_TURN_RECALL_MIN_STEP_MS
			? undefined
			: (classifierOverride ??
				(await createBoolClassifier(ctx.modelRegistry, settings, coldStart, options?.signal).catch(
					() => undefined,
				)));
	const modelLabel = resolveModelLabel(settings);
	const gateTraceId = randomUUID();
	const gate = await runRecallGateEvaluation(pi, classify, {
		gateTraceId,
		modelLabel,
		engine,
		promptText,
		projectTags,
		branch,
		remainingMs,
		...(options?.signal ? { signal: options.signal } : {}),
		...(coldStart && options?.budgetMs === undefined
			? { maxGateStepMs: LOCAL_RECALL_COLD_START_TIMEOUT_MS }
			: {}),
		requestContext: {
			...recallRequestContext(ctx),
			projectTags: projectTags
				.split(",")
				.map((tag) => tag.trim())
				.filter(Boolean),
		},
	});
	return collectPreTurnCandidates(pi, {
		ctx,
		settings,
		branch,
		promptText,
		projectTags,
		emptyTrace,
		gateTraceId,
		modelLabel,
		engine,
		gate,
		classify,
		coarseColdStart: coldStart || firstTurn,
		remainingMs,
		...(options?.signal ? { signal: options.signal } : {}),
		...(options?.embedder ? { embedder: options.embedder } : {}),
		...(options?.recordMemoryAccess ? { recordMemoryAccess: options.recordMemoryAccess } : {}),
	});
}

export async function runPostTurnRecall(
	pi: ExtensionAPI,
	trace: TurnRecallTrace,
	messages: readonly unknown[],
): Promise<void> {
	emitTurnOutcomeBackfills(pi, trace, inspectTurnMessages(messages));
}
