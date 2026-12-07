import type { CorpusEntryV1 } from "./corpus-store";
import type { DecisionPoint } from "./decision-point";
import {
	type DecisionQuestionId,
	type DecisionValue,
	DISPATCH_ROUTES,
	isDecisionQuestionId,
	NO_DISPATCH,
} from "./questions";

/** One labeled example: the input a caller would pass and the answers a good model gives. */
export interface CalibrationSample {
	readonly question: DecisionQuestionId;
	readonly input: Readonly<Record<string, unknown>>;
	readonly expected: Readonly<Record<string, DecisionValue>>;
}

export interface CalibrationReport {
	readonly total: number;
	readonly correct: number;
	readonly accuracy: number;
	readonly minAccuracy: number;
	readonly passed: boolean;
	/** Indexes of the samples answered wrongly or by fallback. */
	readonly failed: readonly number[];
}

/** Scores count as right within this distance of the label. */
const SCORE_TOLERANCE = 0.25;

function matches(expected: DecisionValue, actual: DecisionValue): boolean {
	if (typeof expected === "number" && typeof actual === "number")
		return Math.abs(expected - actual) <= SCORE_TOLERANCE;
	return expected === actual;
}

/** Parse a fixture file's samples; unknown question ids are an error, not a skip. */
export function parseCalibrationSamples(raw: unknown): CalibrationSample[] {
	if (!Array.isArray(raw)) throw new Error("Calibration samples must be an array");
	return raw.map((item, index) => {
		const sample = item as { question?: unknown; input?: unknown; expected?: unknown };
		if (typeof sample.question !== "string" || !isDecisionQuestionId(sample.question))
			throw new Error(`Calibration sample ${index} has an unknown question`);
		if (typeof sample.input !== "object" || sample.input === null)
			throw new Error(`Calibration sample ${index} has no input`);
		if (typeof sample.expected !== "object" || sample.expected === null)
			throw new Error(`Calibration sample ${index} has no expected answers`);
		return {
			question: sample.question,
			input: sample.input as Record<string, unknown>,
			expected: sample.expected as Record<string, DecisionValue>,
		};
	});
}

function parseRerankCandidateIds(candidatesText: unknown): Record<string, string> {
	const map: Record<string, string> = {};
	if (typeof candidatesText !== "string") return map;
	for (const line of candidatesText.split("\n")) {
		const match = /^(c\d+)\[([^\]]+)\]:/.exec(line.trim());
		if (match?.[1] && match[2]) map[match[1]] = match[2].trim();
	}
	return map;
}

function deriveRecallGateExpected(entry: CorpusEntryV1): Record<string, DecisionValue> | undefined {
	if (!entry.outcome) return undefined;
	const derived: Record<string, DecisionValue> = {};
	if (typeof entry.outcome.calledKnowledgeSearch === "boolean") {
		derived.needVault = entry.outcome.calledKnowledgeSearch;
	}
	if (typeof entry.outcome.calledHarnessRecall === "boolean") {
		derived.needSessionRecall = entry.outcome.calledHarnessRecall;
	}
	if (typeof entry.outcome.calledTemporalRecall === "boolean") {
		derived.needTemporal = entry.outcome.calledTemporalRecall;
	}
	return Object.keys(derived).length > 0 ? derived : undefined;
}

function deriveRecallRerankExpected(entry: CorpusEntryV1): Record<string, DecisionValue> | undefined {
	if (!entry.outcome || !Array.isArray(entry.outcome.citedCandidates)) return undefined;
	const parsedIds = parseRerankCandidateIds(entry.input.candidates);
	const slotMap = entry.outcome.candidateSlots ?? {};
	const slots = [...new Set([...Object.keys(slotMap), ...Object.keys(parsedIds)])];
	if (slots.length === 0) return undefined;
	const cited = new Set(entry.outcome.citedCandidates.map((item) => item.trim().toLowerCase()));
	const derived: Record<string, DecisionValue> = {};
	for (const slot of slots) {
		const aliases = [slotMap[slot], parsedIds[slot]]
			.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
			.map((v) => v.trim().toLowerCase());
		derived[slot] = aliases.some((alias) => cited.has(alias));
	}
	return Object.keys(derived).length > 0 ? derived : undefined;
}

function deriveMemoryWriteExpected(entry: CorpusEntryV1): Record<string, DecisionValue> | undefined {
	const action = entry.outcome?.userAction;
	if (!action) return undefined;
	if (action === "accepted" || action === "edited") {
		const worthMemory = entry.jev.verdicts.worthMemory?.[0] === true;
		const worthVault = entry.jev.verdicts.worthVault?.[0] === true;
		return worthMemory || worthVault ? { worthMemory, worthVault } : { worthMemory: true, worthVault: false };
	}
	if (action === "rejected" || action === "dismissed" || action === "ignored") {
		return { worthMemory: false, worthVault: false };
	}
	return undefined;
}

function deriveBotDispatchExpected(entry: CorpusEntryV1): Record<string, DecisionValue> | undefined {
	const action = entry.outcome?.userAction;
	if (!action) return undefined;
	if (action === "accepted") {
		const rawRoute = entry.jev.verdicts.route?.[0];
		const route =
			typeof rawRoute === "string" && (rawRoute === NO_DISPATCH || Object.hasOwn(DISPATCH_ROUTES, rawRoute))
				? rawRoute
				: NO_DISPATCH;
		return { route };
	}
	if (action === "overridden") {
		const target = entry.outcome?.targetRoute?.trim();
		if (target && (target === NO_DISPATCH || Object.hasOwn(DISPATCH_ROUTES, target))) {
			return { route: target };
		}
		return undefined;
	}
	if (action === "rejected" || action === "dismissed" || action === "ignored") {
		return { route: NO_DISPATCH };
	}
	return undefined;
}

function deriveExpectedFromCorpus(entry: CorpusEntryV1): Record<string, DecisionValue> | undefined {
	if (entry.outcome?.expected && Object.keys(entry.outcome.expected).length > 0) {
		return { ...entry.outcome.expected };
	}
	if (entry.teacher?.expected && Object.keys(entry.teacher.expected).length > 0) {
		return { ...entry.teacher.expected };
	}
	switch (entry.question) {
		case "recall-gate.v1":
			return deriveRecallGateExpected(entry);
		case "recall-rerank.v1":
			return deriveRecallRerankExpected(entry);
		case "memory-write-gate.v1":
			return deriveMemoryWriteExpected(entry);
		case "bot-dispatch.v1":
			return deriveBotDispatchExpected(entry);
		default:
			return undefined;
	}
}

/**
 * Parses either a JSON array of `CalibrationSample` or a `v: 1` decision corpus JSONL file.
 * Unlabeled corpus lines (without teacher or outcome labels) are skipped; unknown questions throw.
 */
export function parseCalibrationFile(rawText: string): CalibrationSample[] {
	const trimmed = rawText.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith("[")) {
		return parseCalibrationSamples(JSON.parse(trimmed));
	}
	const samples: CalibrationSample[] = [];
	const lines = trimmed.split("\n");
	for (const [index, line] of lines.entries()) {
		const text = line.trim();
		if (!text) continue;
		const parsed = JSON.parse(text) as Record<string, unknown>;
		if (parsed.v === 1) {
			if (typeof parsed.question !== "string" || !isDecisionQuestionId(parsed.question)) {
				throw new Error(`Corpus line ${index} has an unknown question`);
			}
			if (typeof parsed.input !== "object" || parsed.input === null) {
				throw new Error(`Corpus line ${index} has no input`);
			}
			const expected = deriveExpectedFromCorpus(parsed as unknown as CorpusEntryV1);
			if (!expected) continue;
			samples.push({
				question: parsed.question,
				input: parsed.input as Record<string, unknown>,
				expected,
			});
			continue;
		}
		samples.push(...parseCalibrationSamples([parsed]));
	}
	return samples;
}

/**
 * Calibration gate: asks every sample through the decision point (so egress rules apply) and
 * fails below `minAccuracy`. A fallback answer counts as wrong.
 */
export async function runCalibration(
	point: Pick<DecisionPoint, "decide">,
	samples: readonly CalibrationSample[],
	minAccuracy: number,
): Promise<CalibrationReport> {
	const failed: number[] = [];
	for (const [index, sample] of samples.entries()) {
		const decision = await point.decide({ question: sample.question, input: sample.input });
		const right =
			decision.source === "model" &&
			Object.entries(sample.expected).every(([id, value]) => {
				const answer = decision.verdicts[id];
				return answer !== undefined && matches(value, answer.value);
			});
		if (!right) failed.push(index);
	}
	const total = samples.length;
	const correct = total - failed.length;
	const accuracy = total ? correct / total : 0;
	return { total, correct, accuracy, minAccuracy, passed: total > 0 && accuracy >= minAccuracy, failed };
}
