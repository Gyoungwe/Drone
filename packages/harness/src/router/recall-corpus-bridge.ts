import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	doubleScrubRecall,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidateItem,
	type RecallErrorKind,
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
		readonly engine?: "laya-local" | "hosted-jev" | "rule";
		readonly source: "model" | "fallback";
		readonly reason?: CorpusFallbackReason;
		readonly verdicts: Readonly<Record<string, readonly [boolean | string | number, number | null]>>;
	};
	readonly latencyMs?: number;
	readonly rawMinConfidence?: number;
	readonly rawConfidences?: Readonly<Record<string, number>>;
	readonly candidateSlots?: Readonly<Record<string, string>>;
	readonly errorKind?: RecallErrorKind;
	readonly domain?: readonly string[];
}

function emitDecisionCorpus(pi: ExtensionAPI, event: DecisionCorpusEvent): void {
	try {
		pi.events.emit(DECISION_CORPUS_CHANNEL, event);
	} catch {
		// Standalone Pi or listener errors must never break the turn.
	}
}

function toCompactBoolVerdicts(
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
		readonly engine?: "laya-local" | "hosted-jev" | "rule";
		readonly latencyMs?: number;
		readonly input: Readonly<Record<string, string | boolean>>;
		readonly verdicts?: Readonly<Record<string, { value: boolean; confidence: number }>>;
		readonly lowConf: boolean;
		readonly errorKind?: RecallErrorKind;
		readonly fallbackValues: Readonly<Record<string, boolean>>;
		readonly candidateSlots?: Readonly<Record<string, string>>;
	},
): void {
	const verdicts = params.verdicts ?? {};
	const compact = toCompactBoolVerdicts(verdicts, params.lowConf ? params.fallbackValues : undefined);
	const rawConfidences = Object.fromEntries(Object.entries(verdicts).map(([k, v]) => [k, v.confidence]));
	emitDecisionCorpus(pi, {
		v: 1,
		traceId: params.traceId,
		question: params.question,
		input: params.input,
		jev: {
			model: params.modelLabel,
			...(params.engine ? { engine: params.engine } : {}),
			source: params.lowConf ? "fallback" : "model",
			...(params.lowConf && !params.errorKind ? { reason: "low-confidence" } : {}),
			verdicts: compact.verdicts,
		},
		...(params.latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(params.latencyMs)) } : {}),
		...(compact.rawMinConfidence !== undefined ? { rawMinConfidence: compact.rawMinConfidence } : {}),
		...(Object.keys(rawConfidences).length > 0 ? { rawConfidences } : {}),
		...(params.candidateSlots ? { candidateSlots: params.candidateSlots } : {}),
		...(params.errorKind ? { errorKind: params.errorKind } : {}),
	});
}

export function emitBotDispatchCorpus(
	pi: ExtensionAPI,
	params: {
		readonly traceId: string;
		readonly modelLabel: string;
		readonly engine?: "laya-local" | "hosted-jev" | "rule";
		readonly latencyMs?: number;
		readonly request: string;
		readonly candidates: string;
		readonly route: string;
		readonly confidence: number;
		readonly belowThreshold: boolean;
		readonly domain?: readonly string[];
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
			...(params.engine ? { engine: params.engine } : {}),
			source: params.belowThreshold ? "fallback" : "model",
			...(params.belowThreshold ? { reason: "low-confidence" } : {}),
			verdicts: {
				route: params.belowThreshold ? ["none", null] : [params.route, params.confidence],
			},
		},
		...(params.latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(params.latencyMs)) } : {}),
		rawMinConfidence: params.confidence,
		rawConfidences: { route: params.confidence },
		...(params.domain ? { domain: params.domain } : {}),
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

const BEFORE_REF_BOUNDARY_RE = /[a-z0-9_./\\-]/;
const AFTER_REF_IDENT_RE = /[a-z0-9_/-]/;

/** Boundary-aware reference match so short paths/ids (e.g. `qc.md` or `des`) never match `rna-qc.md` / `deseq2.md`. */
function containsExactReference(haystackLower: string, rawNeedle: string): boolean {
	const needle = rawNeedle.trim().toLowerCase();
	if (needle.length < 3) return false;
	let from = 0;
	while (from <= haystackLower.length - needle.length) {
		const idx = haystackLower.indexOf(needle, from);
		if (idx < 0) return false;
		const prev = idx > 0 ? haystackLower[idx - 1] : "";
		const nextIdx = idx + needle.length;
		const next = nextIdx < haystackLower.length ? haystackLower[nextIdx] : "";
		const afterNext = nextIdx + 1 < haystackLower.length ? haystackLower[nextIdx + 1] : "";
		const badPrev = Boolean(prev && BEFORE_REF_BOUNDARY_RE.test(prev));
		const badNext = Boolean(
			next &&
				(AFTER_REF_IDENT_RE.test(next) ||
					next === "\\" ||
					(next === "." && Boolean(afterNext && /[a-z0-9_-]/.test(afterNext)))),
		);
		if (!badPrev && !badNext) return true;
		from = idx + 1;
	}
	return false;
}

function safeEmitOutcome(pi: ExtensionAPI, event: RecallOutcomeEvent): void {
	try {
		pi.events.emit(RECALL_OUTCOME_CHANNEL, event);
	} catch {
		// Standalone Pi or listener errors must never break post-turn processing.
	}
}

const TEMPORAL_RECALL_KEYS = ["timeRange", "since", "until", "after", "before"] as const;

function hasNonEmptyTemporalValue(value: unknown, allowRangeObject: boolean): boolean {
	if (typeof value === "string") return value.trim().length > 0;
	if (!allowRangeObject || !value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.values(value as Record<string, unknown>).some(
		(entry) =>
			(typeof entry === "string" && entry.trim().length > 0) ||
			(typeof entry === "number" && Number.isFinite(entry) && entry > 0),
	);
}

export function isTemporalRecallTool(name: string, payload: unknown): boolean {
	const lower = name.toLowerCase();
	if (lower.includes("temporal") && lower.includes("recall")) return true;
	if (name !== "harness_recall") return false;
	let obj = payload;
	if (typeof obj === "string") {
		try {
			obj = JSON.parse(obj);
		} catch {
			return false;
		}
	}
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
	const rec = obj as Record<string, unknown>;
	return (
		rec.temporal === true ||
		rec.mode === "temporal" ||
		TEMPORAL_RECALL_KEYS.some((k) => hasNonEmptyTemporalValue(rec[k], k === "timeRange"))
	);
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
		safeEmitOutcome(pi, {
			v: 1,
			traceId: trace.gateTraceId,
			question: "recall-gate.v1",
			licenseTier: "user-outcome",
			calledKnowledgeSearch: turn.calledKnowledgeSearch,
			calledHarnessRecall: turn.calledHarnessRecall,
			calledTemporalRecall: turn.calledTemporalRecall,
		});
	}
	if (trace.rerankTraceId && trace.injectedCandidates.length > 0) {
		const cited = trace.injectedCandidates
			.filter((c) =>
				[c.path, c.title, c.id]
					.filter((v): v is string => Boolean(v && v.length >= 3))
					.some((k) => containsExactReference(turn.assistantSearchLower, k)),
			)
			.map((c) => doubleScrubRecall(c.path ?? c.title ?? c.id, 160));
		safeEmitOutcome(pi, {
			v: 1,
			traceId: trace.rerankTraceId,
			question: "recall-rerank.v1",
			licenseTier: "user-outcome",
			citedCandidates: cited,
			...(trace.rerankCandidateSlots ? { candidateSlots: trace.rerankCandidateSlots } : {}),
		});
	}
}
