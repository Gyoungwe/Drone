import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type BoolClassifier, collectCoarseCandidates } from "./recall-candidates.ts";
import { emitBoolDecisionCorpus } from "./recall-corpus-bridge.ts";
import { classifyRecallError, raceWithBudget } from "./recall-errors.ts";
import { buildGateSummary } from "./recall-telemetry.ts";
import {
	doubleScrubRecall,
	GATE_QUESTIONS,
	type RecallDecisionEngine,
	type RecallErrorKind,
	type RecallGateSummary,
	type RecallMemoryStats,
} from "./recall-types.ts";

const RECALL_GATE_THRESHOLD = 0.7;
const MIN_GATE_STEP_MS = 400;
const MAX_GATE_STEP_MS = 2_500;
const MAX_COARSE_PROVIDER_WAIT_MS = 700;

export interface RecallGateDecision {
	readonly needVault: boolean;
	readonly needSessionRecall: boolean;
	readonly needTemporal: boolean;
	readonly uncertain: readonly string[];
}

export function evaluateRecallGate(
	verdicts: Awaited<ReturnType<BoolClassifier>> | undefined,
): RecallGateDecision {
	const uncertain: string[] = [];
	const value = (key: "needVault" | "needSessionRecall" | "needTemporal", coarseFallback: boolean) => {
		const verdict = verdicts?.[key];
		if (!verdict || !Number.isFinite(verdict.confidence) || verdict.confidence < RECALL_GATE_THRESHOLD) {
			uncertain.push(key);
			return coarseFallback;
		}
		return verdict.value;
	};
	return {
		needVault: value("needVault", false),
		needSessionRecall: value("needSessionRecall", true),
		needTemporal: value("needTemporal", true),
		uncertain,
	};
}

async function classifyGate(
	classify: BoolClassifier | undefined,
	state: Readonly<Record<string, string>>,
	budgetMs: number,
): Promise<{ verdicts?: Awaited<ReturnType<BoolClassifier>>; errorKind?: RecallErrorKind }> {
	if (!classify) return { errorKind: "model_unavailable" };
	if (budgetMs < MIN_GATE_STEP_MS) return { errorKind: "budget_exhausted" };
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

export interface RecallGateEvaluation {
	readonly candidates: Awaited<ReturnType<typeof collectCoarseCandidates>>["candidates"];
	readonly verdicts?: Awaited<ReturnType<BoolClassifier>>;
	readonly decisions: RecallGateDecision;
	readonly recallGate: RecallGateSummary;
	readonly memoryStats?: RecallMemoryStats;
}

/** Fetches cheap project/session candidates first, then evaluates each recall dimension independently. */
export async function runRecallGateEvaluation(
	pi: ExtensionAPI,
	classify: BoolClassifier | undefined,
	params: {
		readonly gateTraceId: string;
		readonly modelLabel: string;
		readonly engine: RecallDecisionEngine;
		readonly promptText: string;
		readonly projectTags: string;
		readonly branch: readonly unknown[];
		readonly remainingMs: () => number;
		readonly requestContext?: {
			sessionId?: string;
			projectTrusted?: boolean;
			projectTags?: readonly string[];
		};
		readonly activeSessionBefore?: number;
	},
): Promise<RecallGateEvaluation> {
	const startedAt = Date.now();
	const probe = await collectCoarseCandidates(
		pi,
		params.branch,
		params.promptText,
		{ needVault: false, needSessionRecall: false, needTemporal: false },
		Math.min(MAX_COARSE_PROVIDER_WAIT_MS, params.remainingMs()),
		params.requestContext,
		{ includeLocal: false, includeMemory: false, activeSessionBefore: params.activeSessionBefore },
	);
	const scrubbedReq = doubleScrubRecall(params.promptText, 1_000);
	const gateBudget = Math.min(MAX_GATE_STEP_MS, params.remainingMs());
	const result = await classifyGate(
		classify,
		{ request: scrubbedReq, projectTags: params.projectTags, hasVault: String(probe.hasVault) },
		gateBudget,
	);
	const decisions = evaluateRecallGate(result.verdicts);
	const latencyMs = Date.now() - startedAt;
	const recallGate = buildGateSummary(result.verdicts, decisions, result.errorKind, latencyMs);
	emitBoolDecisionCorpus(pi, {
		traceId: params.gateTraceId,
		question: "recall-gate.v1",
		modelLabel: params.modelLabel,
		engine: params.engine,
		latencyMs,
		input: { request: scrubbedReq, projectTags: params.projectTags, hasVault: probe.hasVault },
		verdicts: result.verdicts,
		lowConf: !result.verdicts,
		errorKind: result.errorKind,
		fallbackValues: {
			needVault: decisions.needVault,
			needSessionRecall: decisions.needSessionRecall,
			needTemporal: decisions.needTemporal,
		},
	});
	return {
		candidates: probe.candidates,
		...(result.verdicts ? { verdicts: result.verdicts } : {}),
		decisions,
		recallGate,
		...(probe.memoryStats ? { memoryStats: probe.memoryStats } : {}),
	};
}
