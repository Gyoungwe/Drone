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
} from "./recall-types.ts";

const RECALL_GATE_THRESHOLD = 0.7;
const MIN_GATE_STEP_MS = 400;
const MAX_GATE_STEP_MS = 2_500;
const MAX_COARSE_PROVIDER_WAIT_MS = 700;
const GATE_KEYS = ["needVault", "needSessionRecall", "needTemporal"] as const;

type GateVerdicts = Record<string, { value: boolean; confidence: number }>;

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

async function runSingleClassify(
	classify: BoolClassifier,
	state: Readonly<Record<string, string>>,
	questions: Readonly<
		Record<string, { type: "bool"; instructions: string; criteria: { true: string; false: string } }>
	>,
	budgetMs: number,
): Promise<{ verdicts?: GateVerdicts; errorKind?: RecallErrorKind }> {
	const result = await raceWithBudget(
		classify(state, questions, budgetMs).then(
			(value) => ({ value }),
			(error: unknown) => ({ errorKind: classifyRecallError(error) }),
		),
		budgetMs,
	);
	if (!result) return { errorKind: "timeout" };
	if ("errorKind" in result) return { errorKind: result.errorKind };
	return result.value && Object.keys(result.value).length > 0
		? { verdicts: result.value }
		: { errorKind: "parse_error" };
}

async function recoverMissingGateKeys(
	classify: BoolClassifier,
	state: Readonly<Record<string, string>>,
	initialVerdicts: GateVerdicts | undefined,
	initialErrorKind: RecallErrorKind | undefined,
	remainingMs: () => number,
	maxStepMs: number,
): Promise<{ verdicts?: GateVerdicts; errorKind?: RecallErrorKind }> {
	const merged: GateVerdicts = { ...(initialVerdicts ?? {}) };
	const missingKeys = GATE_KEYS.filter((key) => !merged[key]);
	let lastError = initialErrorKind;
	for (const key of missingKeys) {
		const avail = remainingMs();
		if (avail < MIN_GATE_STEP_MS) break;
		const single = await runSingleClassify(
			classify,
			state,
			{ [key]: GATE_QUESTIONS[key] },
			Math.min(maxStepMs, avail),
		);
		const recovered = single.verdicts?.[key];
		if (recovered) {
			merged[key] = recovered;
			continue;
		}
		lastError = single.errorKind ?? lastError ?? "parse_error";
		if (lastError === "model_unavailable") break;
	}
	const recoveredCount = Object.keys(merged).length;
	if (recoveredCount === GATE_KEYS.length) return { verdicts: merged };
	if (recoveredCount > 0) return { verdicts: merged, ...(lastError ? { errorKind: lastError } : {}) };
	return { errorKind: lastError ?? "parse_error" };
}

async function classifyGate(
	classify: BoolClassifier | undefined,
	state: Readonly<Record<string, string>>,
	remainingMs: () => number,
	maxStepMs: number,
	engine: RecallDecisionEngine,
): Promise<{ verdicts?: GateVerdicts; errorKind?: RecallErrorKind }> {
	if (!classify) return { errorKind: "model_unavailable" };
	const budgetMs = Math.min(maxStepMs, remainingMs());
	if (budgetMs < MIN_GATE_STEP_MS) return { errorKind: "budget_exhausted" };
	const first = await runSingleClassify(classify, state, GATE_QUESTIONS, budgetMs);
	const hasAllKeys = first.verdicts !== undefined && GATE_KEYS.every((key) => Boolean(first.verdicts?.[key]));
	if (hasAllKeys) return first;
	if (engine === "laya-local" && remainingMs() >= MIN_GATE_STEP_MS) {
		return recoverMissingGateKeys(classify, state, first.verdicts, first.errorKind, remainingMs, maxStepMs);
	}
	return first;
}

export interface RecallGateEvaluation {
	readonly candidates: Awaited<ReturnType<typeof collectCoarseCandidates>>["candidates"];
	readonly verdicts?: Awaited<ReturnType<BoolClassifier>>;
	readonly decisions: RecallGateDecision;
	readonly recallGate: RecallGateSummary;
	readonly knowledgeCount?: number;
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
		readonly maxGateStepMs?: number;
		readonly requestContext?: {
			sessionId?: string;
			cwd?: string;
			projectTrusted?: boolean;
			projectTags?: readonly string[];
		};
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
		{ includeLocal: false },
	);
	const scrubbedReq = doubleScrubRecall(params.promptText, 1_000);
	const maxStepMs = params.maxGateStepMs ?? MAX_GATE_STEP_MS;
	const result = await classifyGate(
		classify,
		{ request: scrubbedReq, projectTags: params.projectTags, hasVault: String(probe.hasVault) },
		params.remainingMs,
		maxStepMs,
		params.engine,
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
		...(probe.knowledgeCount !== undefined ? { knowledgeCount: probe.knowledgeCount } : {}),
	};
}
