import type { CorpusEntryV1 } from "./corpus-store";
import type { DecisionPoint } from "./decision-point";
import { type DecisionQuestionId, type DecisionValue, isDecisionQuestionId } from "./questions";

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

function deriveExpectedFromCorpus(entry: CorpusEntryV1): Record<string, DecisionValue> | undefined {
	if (entry.outcome?.expected && Object.keys(entry.outcome.expected).length > 0) {
		return { ...entry.outcome.expected };
	}
	if (entry.teacher?.expected && Object.keys(entry.teacher.expected).length > 0) {
		return { ...entry.teacher.expected };
	}
	if (entry.question === "recall-gate.v1" && entry.outcome) {
		const derived: Record<string, DecisionValue> = {};
		if (typeof entry.outcome.calledKnowledgeSearch === "boolean") {
			derived.needVault = entry.outcome.calledKnowledgeSearch;
		}
		if (typeof entry.outcome.calledHarnessRecall === "boolean") {
			derived.needSessionRecall = entry.outcome.calledHarnessRecall;
		}
		if (Object.keys(derived).length > 0) return derived;
	}
	return undefined;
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
