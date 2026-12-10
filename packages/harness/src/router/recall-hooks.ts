import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { SummaryCompletion } from "../briefs/service.ts";
import type { ModelSettings } from "../models/settings.ts";
import { summarizeMemoryProposal } from "./memory-proposal-summary.ts";
import {
	type BoolClassifier,
	collectCoarseCandidates,
	RERANK_TOP_K,
	rerankCandidates,
} from "./recall-candidates.ts";
import { recallRequestContext } from "./recall-context.ts";
import { emitBoolDecisionCorpus, emitTurnOutcomeBackfills } from "./recall-corpus-bridge.ts";
import { classifyRecallError, raceWithBudget } from "./recall-errors.ts";
import {
	buildGateSummary,
	formatBoundedRecallBlock,
	inspectTurnMessages,
	resolveDecisionEngine,
} from "./recall-telemetry.ts";
import {
	buildProjectTags,
	doubleScrubRecall,
	GATE_QUESTIONS,
	MEMORY_PROPOSAL_CHANNEL,
	MEMORY_PROPOSAL_ENTRY,
	MEMORY_QUESTIONS,
	type MemoryProposalEvent,
	type PreTurnRecallResult,
	type RecallDecisionEngine,
	type RecallErrorKind,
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

const RECALL_GATE_THRESHOLD = 0.7;
const MEMORY_WRITE_THRESHOLD = 0.75;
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
			const ans = res.answers[key];
			if (ans?.type !== "bool") throw new SyntaxError("Invalid classifier response");
			const value = ans.probability >= 0.5;
			out[key] = { value, confidence: value ? ans.probability : 1 - ans.probability };
		}
		return out;
	};
}

async function classifyGate(
	classify: BoolClassifier | undefined,
	state: Readonly<Record<string, string>>,
	budgetMs: number,
): Promise<{ verdicts?: Awaited<ReturnType<BoolClassifier>>; errorKind?: RecallErrorKind }> {
	if (!classify) return { errorKind: "model_unavailable" };
	if (budgetMs < PRE_TURN_RECALL_MIN_STEP_MS) return { errorKind: "budget_exhausted" };
	const result = await raceWithBudget(
		classify(state, GATE_QUESTIONS, budgetMs).then(
			(value) => ({ value }),
			(error: unknown) => ({ errorKind: classifyRecallError(error) }),
		),
		budgetMs,
	);
	if (!result) return { errorKind: "timeout" };
	if ("errorKind" in result) return { errorKind: result.errorKind };
	return result.value ? { verdicts: result.value } : { errorKind: "parse_error" };
}

async function runGateCheck(
	pi: ExtensionAPI,
	classify: BoolClassifier | undefined,
	params: {
		readonly gateTraceId: string;
		readonly modelLabel: string;
		readonly engine: RecallDecisionEngine;
		readonly promptText: string;
		readonly projectTags: string;
		readonly remainingMs: () => number;
		readonly requestContext?: { sessionId?: string; projectTrusted?: boolean };
	},
) {
	const startedAt = Date.now();
	const probe = await collectCoarseCandidates(
		pi,
		[],
		params.promptText,
		{
			needVault: false,
			needSessionRecall: false,
			needTemporal: false,
		},
		params.remainingMs(),
		params.requestContext,
	);
	const scrubbedReq = doubleScrub(params.promptText, 1000);
	const gateBudget = params.remainingMs();
	const result = await classifyGate(
		classify,
		{ request: scrubbedReq, projectTags: params.projectTags, hasVault: String(probe.hasVault) },
		gateBudget,
	);
	const { verdicts, errorKind } = result;
	const lowConf = !verdicts || Object.values(verdicts).some((v) => v.confidence < RECALL_GATE_THRESHOLD);
	const latencyMs = Date.now() - startedAt;
	const recallGate = buildGateSummary(verdicts, lowConf, errorKind, latencyMs);
	emitBoolDecisionCorpus(pi, {
		traceId: params.gateTraceId,
		question: "recall-gate.v1",
		modelLabel: params.modelLabel,
		engine: params.engine,
		latencyMs,
		input: { request: scrubbedReq, projectTags: params.projectTags, hasVault: probe.hasVault },
		verdicts,
		lowConf,
		errorKind,
		fallbackValues: { needVault: false, needSessionRecall: false, needTemporal: false },
	});
	return { verdicts, lowConf, recallGate, memoryStats: probe.memoryStats };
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
		readonly recallGate: NonNullable<PreTurnRecallResult["recallGate"]>;
		readonly classify: BoolClassifier | undefined;
		readonly verdicts: Awaited<ReturnType<BoolClassifier>>;
		readonly memoryStats?: PreTurnRecallResult["memoryStats"];
		readonly remainingMs: () => number;
	},
): Promise<PreTurnRecallResult> {
	const memoryResult = params.memoryStats ? { memoryStats: params.memoryStats } : {};
	const emptyResult = () => ({
		projectTags: params.projectTags,
		engine: params.engine,
		recallGate: params.recallGate,
		...memoryResult,
		trace: { ...params.emptyTrace, gateTraceId: params.gateTraceId },
	});
	const verdicts = params.verdicts;
	if (!verdicts || Object.values(verdicts).some((item) => item.confidence < RECALL_GATE_THRESHOLD)) {
		return emptyResult();
	}
	const flags = {
		needVault: verdicts.needVault?.value === true,
		needSessionRecall: verdicts.needSessionRecall?.value === true,
		needTemporal: verdicts.needTemporal?.value === true,
	};
	if (!flags.needVault && !flags.needSessionRecall && !flags.needTemporal) return emptyResult();
	const candidatesBudget = params.remainingMs();
	if (candidatesBudget < PRE_TURN_RECALL_MIN_STEP_MS) return emptyResult();
	const candidates = await collectCoarseCandidates(
		pi,
		params.branch,
		params.promptText,
		flags,
		candidatesBudget,
		recallRequestContext(params.ctx),
	);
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
		candidates.candidates,
		canRerank ? rerankBudget : undefined,
	);
	return {
		projectTags: params.projectTags,
		engine: params.engine,
		recallGate: params.recallGate,
		...memoryResult,
		...(candidates.memoryStats ? { memoryStats: candidates.memoryStats } : {}),
		...(reranked.summary ? { recallRerank: reranked.summary } : {}),
		contextBlock: formatBoundedRecallBlock(reranked.selected, RERANK_TOP_K),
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

/** Pre-turn recall-gate + recall-rerank pipeline (designed to run in parallel with turn routing via Promise.all). */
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
	const { verdicts, lowConf, recallGate, memoryStats } = await runGateCheck(pi, classify, {
		gateTraceId,
		modelLabel,
		engine,
		promptText,
		projectTags,
		remainingMs,
		requestContext: recallRequestContext(ctx),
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
		recallGate,
		classify,
		verdicts: lowConf ? undefined : verdicts,
		memoryStats,
		remainingMs,
	});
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
		const classify =
			classifierOverride ?? (await createBoolClassifier(ctx.modelRegistry, settings).catch(() => undefined));
		if (!classify) return;
		const toolsUsedText = doubleScrub(turn.toolsUsed.join(", "), 200);
		const startedAt = Date.now();
		const verdicts = await classify(
			{ userSummary: trace.userPrompt, assistantSummary: turn.assistantSummary, toolsUsed: toolsUsedText },
			MEMORY_QUESTIONS,
		).catch(() => undefined);
		const latencyMs = Date.now() - startedAt;
		if (!verdicts) return;
		const proposalTraceId = randomUUID();
		const lowConf = Object.values(verdicts).some((v) => v.confidence < MEMORY_WRITE_THRESHOLD);
		emitBoolDecisionCorpus(pi, {
			traceId: proposalTraceId,
			question: "memory-write-gate.v1",
			modelLabel: resolveModelLabel(settings),
			engine: resolveDecisionEngine(settings),
			latencyMs,
			input: {
				userSummary: trace.userPrompt,
				assistantSummary: turn.assistantSummary,
				toolsUsed: toolsUsedText,
			},
			verdicts,
			lowConf,
			fallbackValues: { worthMemory: false, worthVault: false },
		});
		if (lowConf) return;
		const worthMemory = verdicts.worthMemory?.value === true;
		const worthVault = verdicts.worthVault?.value === true;
		if (!worthMemory && !worthVault) return;
		const fallbackModel =
			ctx.model?.provider && ctx.model?.id
				? { provider: ctx.model.provider, model: ctx.model.id }
				: undefined;
		const draft = await summarizeMemoryProposal(
			ctx.modelRegistry,
			settings,
			{
				userPrompt: trace.proposalUserPrompt || trace.userPrompt,
				assistantSummary: turn.proposalAssistantSummary || turn.assistantSummary,
				toolsUsed: turn.toolsUsed,
				worthMemory,
				worthVault,
			},
			{
				...(summaryCompleteOverride ? { complete: summaryCompleteOverride } : {}),
				...(fallbackModel ? { fallbackModel } : {}),
			},
		);
		const proposal: MemoryProposalEvent = {
			v: 1,
			traceId: proposalTraceId,
			worthMemory,
			worthVault,
			...draft,
		};
		pi.appendEntry(MEMORY_PROPOSAL_ENTRY, proposal);
		pi.events.emit(MEMORY_PROPOSAL_CHANNEL, proposal);
	} catch {
		// Post-turn background work must never produce an unhandled rejection.
	}
}
