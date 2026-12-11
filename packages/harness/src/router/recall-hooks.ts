import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { SummaryCompletion } from "../briefs/service.ts";
import type { ModelSettings } from "../models/settings.ts";
import {
	type BoolClassifier,
	collectCoarseCandidates,
	RERANK_TOP_K,
	rankCoarseCandidates,
	rerankCandidates,
} from "./recall-candidates.ts";
import { recallRequestContext } from "./recall-context.ts";
import { emitTurnOutcomeBackfills } from "./recall-corpus-bridge.ts";
import { runRecallGateEvaluation } from "./recall-gate-eval.ts";
import {
	createMemoryProposal,
	memoryProposalSkipReason,
	proposalHistoryState,
} from "./recall-proposal-gate.ts";
import {
	appendMemoryProposalSkip,
	formatBoundedRecallBlock,
	inspectTurnMessages,
	resolveDecisionEngine,
} from "./recall-telemetry.ts";
import {
	buildProjectTags,
	doubleScrubRecall,
	type MemoryProposalSkipReason,
	type PreTurnRecallResult,
	type RecallDecisionEngine,
	type TurnRecallTrace,
} from "./recall-types.ts";

export { DECISION_CORPUS_CHANNEL, type DecisionCorpusEvent } from "./recall-corpus-bridge.ts";
export type {
	MemoryProposalEvent,
	PreTurnRecallResult,
	RecallCandidateItem,
	RecallCandidatesRequest,
	RecallErrorKind,
	RecallMemoryStats,
	RecallOutcomeEvent,
	TurnRecallTrace,
} from "./recall-types.ts";
export {
	buildProjectTags,
	MEMORY_PROPOSAL_CHANNEL,
	MEMORY_PROPOSAL_ENTRY,
	RECALL_CANDIDATES_CHANNEL,
	RECALL_INJECT_MAX_CHARS,
	RECALL_MESSAGE_TYPE,
	RECALL_OUTCOME_CHANNEL,
} from "./recall-types.ts";

export const RECALL_TIMEOUT_MS = 4_500;
export const LOCAL_RECALL_TIMEOUT_MS = 2_500;
export const PRE_TURN_RECALL_BUDGET_MS = 3_000;
export const PRE_TURN_RECALL_MIN_STEP_MS = 400;

const resolveModelLabel = (settings: ModelSettings): string =>
	settings.jev
		? `${settings.jev.provider}/${settings.jev.resolvedModel ?? settings.jev.model}`
		: "jev-latest";
const doubleScrub = doubleScrubRecall;

async function createBoolClassifier(
	registry: ModelRegistry,
	settings: ModelSettings,
): Promise<BoolClassifier | undefined> {
	const ref = settings.jev;
	const model = ref ? registry.findOfType("classifier", ref.provider, ref.model) : undefined;
	const apiKey =
		ref && model ? (ref.apiKey ?? (await registry.getApiKeyForProvider(ref.provider))) : undefined;
	if (!model || !apiKey) return undefined;
	const defaultTimeoutMs =
		resolveDecisionEngine(settings) === "laya-local" ? LOCAL_RECALL_TIMEOUT_MS : RECALL_TIMEOUT_MS;
	return async (state, questions, timeoutOverrideMs) => {
		const effectiveTimeoutMs =
			timeoutOverrideMs !== undefined ? Math.min(defaultTimeoutMs, timeoutOverrideMs) : defaultTimeoutMs;
		const res = await registry.classify(
			model,
			{ state: { ...state }, questions: { ...questions } },
			{ apiKey, signal: AbortSignal.timeout(Math.max(1, effectiveTimeoutMs)) },
		);
		if (res.stopReason !== "stop") throw new SyntaxError("Invalid classifier response");
		const out: Record<string, { value: boolean; confidence: number }> = {};
		for (const key of Object.keys(questions)) {
			const answer = res.answers[key];
			if (answer?.type !== "bool") throw new SyntaxError("Invalid classifier response");
			const value = answer.probability >= 0.5;
			out[key] = { value, confidence: value ? answer.probability : 1 - answer.probability };
		}
		return out;
	};
}

export interface PreTurnRecallOptions {
	readonly budgetMs?: number;
	readonly now?: () => number;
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
		readonly remainingMs: () => number;
	},
): Promise<PreTurnRecallResult> {
	let candidates: Awaited<ReturnType<typeof collectCoarseCandidates>>["candidates"] = [];
	let memoryStats = params.gate.memoryStats;
	const { needVault, needSessionRecall, needTemporal } = params.gate.decisions;
	if (
		(needVault || needSessionRecall || needTemporal) &&
		params.remainingMs() >= PRE_TURN_RECALL_MIN_STEP_MS
	) {
		const retrieved = await collectCoarseCandidates(
			pi,
			params.branch,
			params.promptText,
			params.gate.decisions,
			Math.min(700, params.remainingMs()),
			{
				...recallRequestContext(params.ctx),
				projectTags: params.projectTags
					.split(",")
					.map((tag) => tag.trim())
					.filter(Boolean),
			},
			{ includeLocal: needTemporal, includeMemory: true },
		);
		candidates = rankCoarseCandidates(params.promptText, retrieved.candidates);
		memoryStats = { ...memoryStats, ...retrieved.memoryStats };
	}
	const rerankBudget = params.remainingMs();
	const canRerank =
		params.settings.jev?.recallRerank !== false && rerankBudget >= PRE_TURN_RECALL_MIN_STEP_MS;
	const reranked = await rerankCandidates(
		pi,
		params.modelLabel,
		params.engine,
		params.classify,
		canRerank,
		params.promptText,
		candidates,
		canRerank ? rerankBudget : undefined,
	);
	return {
		projectTags: params.projectTags,
		engine: params.engine,
		recallGate: params.gate.recallGate,
		...(memoryStats ? { memoryStats } : {}),
		...(reranked.summary ? { recallRerank: reranked.summary } : {}),
		...(reranked.selected.length
			? { contextBlock: formatBoundedRecallBlock(reranked.selected, RERANK_TOP_K) }
			: {}),
		trace: {
			gateTraceId: params.gateTraceId,
			rerankTraceId: reranked.traceId,
			injectedCandidates: reranked.selected,
			...(reranked.candidateSlots ? { rerankCandidateSlots: reranked.candidateSlots } : {}),
			userPrompt: params.emptyTrace.userPrompt,
			proposalUserPrompt: params.emptyTrace.proposalUserPrompt,
		},
	};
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
		proposalUserPrompt: doubleScrub(promptText, 1_200),
	};
	if (settings.jev?.recallGate === false) return { projectTags, trace: emptyTrace };
	const now = options?.now ?? Date.now;
	const deadline = now() + (options?.budgetMs ?? PRE_TURN_RECALL_BUDGET_MS);
	const remainingMs = () => deadline - now();
	const classify =
		classifierOverride ?? (await createBoolClassifier(ctx.modelRegistry, settings).catch(() => undefined));
	const modelLabel = resolveModelLabel(settings);
	const engine = resolveDecisionEngine(settings);
	const gateTraceId = randomUUID();
	const gate = await runRecallGateEvaluation(pi, classify, {
		gateTraceId,
		modelLabel,
		engine,
		promptText,
		projectTags,
		branch,
		remainingMs,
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
		remainingMs,
	});
}

function emitProposalSkip(pi: ExtensionAPI, reason: MemoryProposalSkipReason): void {
	appendMemoryProposalSkip(pi, reason);
}

export async function runPostTurnRecallAndMemoryGate(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settings: ModelSettings,
	trace: TurnRecallTrace,
	messages: readonly unknown[],
	classifierOverride?: BoolClassifier,
	summaryCompleteOverride?: SummaryCompletion,
): Promise<void> {
	try {
		const turn = inspectTurnMessages(messages);
		try {
			emitTurnOutcomeBackfills(pi, trace, turn);
		} catch {
			// Listener errors on outcome backfill must never prevent memory gate or throw.
		}
		if (settings.jev?.memoryWriteGate === false) return;
		const proposalPrompt = trace.proposalUserPrompt || trace.userPrompt;
		const proposalSummary = turn.proposalAssistantSummary || turn.assistantSummary;
		const history = proposalHistoryState(ctx.sessionManager?.getBranch?.() ?? []);
		const skipReason = memoryProposalSkipReason({
			userPrompt: proposalPrompt,
			assistantSummary: proposalSummary,
			toolsUsed: turn.toolsUsed,
			roundsSinceLastProposal: history.roundsSinceLastProposal,
			compactionMilestone: history.compactionMilestone,
		});
		if (skipReason) {
			emitProposalSkip(pi, skipReason);
			return;
		}
		const classify =
			classifierOverride ?? (await createBoolClassifier(ctx.modelRegistry, settings).catch(() => undefined));
		if (!classify) return;
		await createMemoryProposal(
			pi,
			ctx,
			settings,
			trace,
			turn,
			proposalPrompt,
			proposalSummary,
			classify,
			summaryCompleteOverride,
		);
	} catch {
		// Post-turn background work must never produce an unhandled rejection.
	}
}
