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
import { emitBoolDecisionCorpus, emitTurnOutcomeBackfills } from "./recall-corpus-bridge.ts";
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
	type TurnRecallTrace,
} from "./recall-types.ts";

export { DECISION_CORPUS_CHANNEL, type DecisionCorpusEvent } from "./recall-corpus-bridge.ts";
export type {
	MemoryProposalEvent,
	PreTurnRecallResult,
	RecallCandidateItem,
	RecallCandidatesRequest,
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
		if (res.stopReason !== "stop") return undefined;
		const out: Record<string, { value: boolean; confidence: number }> = {};
		for (const key of Object.keys(questions)) {
			const ans = res.answers[key];
			if (ans?.type !== "bool") return undefined;
			const value = ans.probability >= 0.5;
			out[key] = { value, confidence: value ? ans.probability : 1 - ans.probability };
		}
		return out;
	};
}

async function raceWithBudget<T>(promise: Promise<T>, remainingMs: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), Math.max(1, remainingMs));
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function runGateCheck(
	pi: ExtensionAPI,
	classify: BoolClassifier,
	params: {
		readonly gateTraceId: string;
		readonly modelLabel: string;
		readonly engine: RecallDecisionEngine;
		readonly promptText: string;
		readonly projectTags: string;
		readonly remainingMs: () => number;
	},
) {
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
	);
	const scrubbedReq = doubleScrub(params.promptText, 1000);
	const startedAt = Date.now();
	const gateBudget = params.remainingMs();
	const verdicts =
		gateBudget < PRE_TURN_RECALL_MIN_STEP_MS
			? undefined
			: await raceWithBudget(
					classify(
						{ request: scrubbedReq, projectTags: params.projectTags, hasVault: String(probe.hasVault) },
						GATE_QUESTIONS,
						gateBudget,
					).catch(() => undefined),
					gateBudget,
				);
	const lowConf = !verdicts || Object.values(verdicts).some((v) => v.confidence < RECALL_GATE_THRESHOLD);
	const recallGate = buildGateSummary(verdicts, lowConf);
	if (verdicts) {
		emitBoolDecisionCorpus(pi, {
			traceId: params.gateTraceId,
			question: "recall-gate.v1",
			modelLabel: params.modelLabel,
			engine: params.engine,
			latencyMs: Date.now() - startedAt,
			input: { request: scrubbedReq, projectTags: params.projectTags, hasVault: probe.hasVault },
			verdicts,
			lowConf,
			fallbackValues: { needVault: false, needSessionRecall: false, needTemporal: false },
		});
	}
	return { verdicts, lowConf, recallGate };
}

export interface PreTurnRecallOptions {
	readonly budgetMs?: number;
	readonly now?: () => number;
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
	if (!classify) return { projectTags, trace: emptyTrace };
	const modelLabel = resolveModelLabel(settings);
	const engine = resolveDecisionEngine(settings);
	const gateTraceId = randomUUID();
	const { verdicts, lowConf, recallGate } = await runGateCheck(pi, classify, {
		gateTraceId,
		modelLabel,
		engine,
		promptText,
		projectTags,
		remainingMs,
	});
	if (lowConf || !verdicts) return { projectTags, engine, recallGate, trace: { ...emptyTrace, gateTraceId } };
	const flags = {
		needVault: verdicts.needVault?.value === true,
		needSessionRecall: verdicts.needSessionRecall?.value === true,
		needTemporal: verdicts.needTemporal?.value === true,
	};
	if (!flags.needVault && !flags.needSessionRecall && !flags.needTemporal) {
		return { projectTags, engine, recallGate, trace: { ...emptyTrace, gateTraceId } };
	}
	const candidatesBudget = remainingMs();
	if (candidatesBudget < PRE_TURN_RECALL_MIN_STEP_MS) {
		return { projectTags, engine, recallGate, trace: { ...emptyTrace, gateTraceId } };
	}
	const { candidates } = await collectCoarseCandidates(pi, branch, promptText, flags, candidatesBudget);
	const rerankBudget = remainingMs();
	const canRerank = settings.jev?.recallRerank !== false && rerankBudget >= PRE_TURN_RECALL_MIN_STEP_MS;
	const reranked = await rerankCandidates(
		pi,
		modelLabel,
		engine,
		classify,
		canRerank,
		promptText,
		candidates,
		canRerank ? rerankBudget : undefined,
	);
	return {
		projectTags,
		engine,
		recallGate,
		...(reranked.summary ? { recallRerank: reranked.summary } : {}),
		contextBlock: formatBoundedRecallBlock(reranked.selected, RERANK_TOP_K),
		trace: {
			gateTraceId,
			rerankTraceId: reranked.traceId,
			injectedCandidates: reranked.selected,
			...(reranked.candidateSlots ? { rerankCandidateSlots: reranked.candidateSlots } : {}),
			userPrompt: emptyTrace.userPrompt,
			proposalUserPrompt: emptyTrace.proposalUserPrompt,
		},
	};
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
