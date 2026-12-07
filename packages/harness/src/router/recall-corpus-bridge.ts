import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	doubleScrubRecall,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidateItem,
	type RecallOutcomeEvent,
	type TurnRecallTrace,
} from "./recall-types.ts";

export const DECISION_CORPUS_CHANNEL = "drone:harness/decision-corpus/v1";

export type CorpusDecisionQuestion =
	| "recall-gate.v1"
	| "recall-rerank.v1"
	| "memory-write-gate.v1"
	| "bot-dispatch.v1";

export type CorpusFallbackReason =
	| "low-confidence"
	| "disabled"
	| "no-key"
	| "network"
	| "timeout"
	| "http-error";

export interface DecisionCorpusEvent {
	readonly v: 1;
	readonly traceId: string;
	readonly question: CorpusDecisionQuestion;
	readonly input: Readonly<Record<string, string | boolean>>;
	readonly jev: {
		readonly model: string;
		readonly source: "model" | "fallback";
		readonly reason?: CorpusFallbackReason;
		readonly verdicts: Readonly<Record<string, readonly [boolean | string | number, number | null]>>;
	};
	readonly rawMinConfidence?: number;
	readonly candidateSlots?: Readonly<Record<string, string>>;
}

export function emitDecisionCorpus(pi: ExtensionAPI, event: DecisionCorpusEvent): void {
	try {
		pi.events.emit(DECISION_CORPUS_CHANNEL, event);
	} catch {
		// Standalone Pi or listener errors must never break the turn.
	}
}

export function toCompactBoolVerdicts(
	verdicts: Readonly<Record<string, { value: boolean; confidence: number }>>,
	fallbackValues?: Readonly<Record<string, boolean>>,
): {
	verdicts: Record<string, readonly [boolean, number | null]>;
	rawMinConfidence: number | undefined;
} {
	const entries = Object.entries(verdicts);
	const confs = entries.map(([, v]) => v.confidence);
	const rawMinConfidence = confs.length > 0 ? Math.min(...confs) : undefined;
	const out: Record<string, readonly [boolean, number | null]> = {};
	if (fallbackValues) {
		for (const [k, val] of Object.entries(fallbackValues)) {
			out[k] = [val, null];
		}
	} else {
		for (const [k, v] of entries) {
			out[k] = [v.value, v.confidence];
		}
	}
	return { verdicts: out, rawMinConfidence };
}

export function emitBoolDecisionCorpus(
	pi: ExtensionAPI,
	params: {
		readonly traceId: string;
		readonly question: Exclude<CorpusDecisionQuestion, "bot-dispatch.v1">;
		readonly modelLabel: string;
		readonly input: Readonly<Record<string, string | boolean>>;
		readonly verdicts: Readonly<Record<string, { value: boolean; confidence: number }>>;
		readonly lowConf: boolean;
		readonly fallbackValues: Readonly<Record<string, boolean>>;
		readonly candidateSlots?: Readonly<Record<string, string>>;
	},
): void {
	const compact = toCompactBoolVerdicts(params.verdicts, params.lowConf ? params.fallbackValues : undefined);
	emitDecisionCorpus(pi, {
		v: 1,
		traceId: params.traceId,
		question: params.question,
		input: params.input,
		jev: {
			model: params.modelLabel,
			source: params.lowConf ? "fallback" : "model",
			...(params.lowConf ? { reason: "low-confidence" } : {}),
			verdicts: compact.verdicts,
		},
		rawMinConfidence: compact.rawMinConfidence,
		...(params.candidateSlots ? { candidateSlots: params.candidateSlots } : {}),
	});
}

export function emitBotDispatchCorpus(
	pi: ExtensionAPI,
	params: {
		readonly traceId: string;
		readonly modelLabel: string;
		readonly request: string;
		readonly candidates: string;
		readonly route: string;
		readonly confidence: number;
		readonly belowThreshold: boolean;
	},
): void {
	emitDecisionCorpus(pi, {
		v: 1,
		traceId: params.traceId,
		question: "bot-dispatch.v1",
		input: {
			request: doubleScrubRecall(params.request, 1000),
			candidates: doubleScrubRecall(params.candidates, 2400),
		},
		jev: {
			model: params.modelLabel,
			source: params.belowThreshold ? "fallback" : "model",
			...(params.belowThreshold ? { reason: "low-confidence" } : {}),
			verdicts: {
				route: params.belowThreshold ? ["none", null] : [params.route, params.confidence],
			},
		},
		rawMinConfidence: params.confidence,
	});
}

export function mergeTurnRecallTrace(
	recallTrace: TurnRecallTrace | undefined,
	dispatchTraceId?: string,
	suggestedBot?: string,
): TurnRecallTrace | undefined {
	if (recallTrace) {
		return {
			...recallTrace,
			...(dispatchTraceId ? { dispatchTraceId } : {}),
			...(suggestedBot ? { suggestedBot } : {}),
		};
	}
	if (!dispatchTraceId) return undefined;
	return { dispatchTraceId, suggestedBot, injectedCandidates: [], userPrompt: "" };
}

export function buildCandidateSlotMap(candidates: readonly RecallCandidateItem[]): Record<string, string> {
	const slots: Record<string, string> = {};
	for (const [i, item] of candidates.entries()) {
		slots[`c${i}`] = doubleScrubRecall(item.path ?? item.title ?? item.id, 160);
	}
	return slots;
}

export function emitTurnOutcomeBackfills(
	pi: ExtensionAPI,
	trace: TurnRecallTrace,
	turn: {
		readonly calledKnowledgeSearch: boolean;
		readonly calledHarnessRecall: boolean;
		readonly calledTemporalRecall: boolean;
		readonly assistantSearchLower: string;
	},
): void {
	if (trace.gateTraceId) {
		pi.events.emit(RECALL_OUTCOME_CHANNEL, {
			v: 1,
			traceId: trace.gateTraceId,
			question: "recall-gate.v1",
			licenseTier: "user-outcome",
			calledKnowledgeSearch: turn.calledKnowledgeSearch,
			calledHarnessRecall: turn.calledHarnessRecall,
			calledTemporalRecall: turn.calledTemporalRecall,
		} satisfies RecallOutcomeEvent);
	}
	if (trace.rerankTraceId && trace.injectedCandidates.length > 0) {
		const cited = trace.injectedCandidates
			.filter((c) =>
				[c.path, c.title, c.id]
					.filter((v): v is string => Boolean(v && v.length >= 3))
					.some((k) => turn.assistantSearchLower.includes(k.toLowerCase())),
			)
			.map((c) => doubleScrubRecall(c.path ?? c.title ?? c.id, 160));
		pi.events.emit(RECALL_OUTCOME_CHANNEL, {
			v: 1,
			traceId: trace.rerankTraceId,
			question: "recall-rerank.v1",
			licenseTier: "user-outcome",
			citedCandidates: cited,
			...(trace.rerankCandidateSlots ? { candidateSlots: trace.rerankCandidateSlots } : {}),
		} satisfies RecallOutcomeEvent);
	}
}
