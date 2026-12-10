import { redactRecall } from "@gyoungwe/drone-harness/recall";
import type { CorpusOutcome, CorpusTeacherJudgment } from "./corpus-schema";
import type { DecisionValue } from "./questions";
import { scrubCommand } from "./scrub";

export const TEACHER_RATIONALE_MAX_CHARS = 40;

export function doubleScrubText(text: string, limit: number): string {
	const first = redactRecall(text);
	const second = scrubCommand(first).text;
	const final = redactRecall(second);
	return final.slice(0, Math.max(0, limit));
}

const scrubValue = (value: DecisionValue): DecisionValue =>
	typeof value === "string" ? doubleScrubText(value, 120) : value;

export function sanitizeTeacher(teacher: CorpusTeacherJudgment | null): CorpusTeacherJudgment | null {
	if (!teacher) return null;
	return {
		model: doubleScrubText(teacher.model, 120),
		trigger: teacher.trigger,
		licenseTier: teacher.licenseTier,
		expected: Object.fromEntries(
			Object.entries(teacher.expected).map(([key, value]) => [key, scrubValue(value)]),
		),
		rationale: doubleScrubText(teacher.rationale, TEACHER_RATIONALE_MAX_CHARS),
	};
}

export function sanitizeOutcome(outcome: CorpusOutcome | null): CorpusOutcome | null {
	if (!outcome) return null;
	const {
		calledKnowledgeSearch,
		calledHarnessRecall,
		calledTemporalRecall,
		citedCandidates,
		candidateSlots,
		userAction,
		targetRoute,
		expected,
	} = outcome;
	return {
		licenseTier: "user-outcome",
		...(calledKnowledgeSearch !== undefined ? { calledKnowledgeSearch } : {}),
		...(calledHarnessRecall !== undefined ? { calledHarnessRecall } : {}),
		...(calledTemporalRecall !== undefined ? { calledTemporalRecall } : {}),
		...(citedCandidates
			? { citedCandidates: citedCandidates.slice(0, 12).map((item) => doubleScrubText(item, 160)) }
			: {}),
		...(candidateSlots
			? {
					candidateSlots: Object.fromEntries(
						Object.entries(candidateSlots)
							.slice(0, 12)
							.map(([key, value]) => [doubleScrubText(key, 16), doubleScrubText(value, 160)]),
					),
				}
			: {}),
		...(userAction !== undefined ? { userAction } : {}),
		...(targetRoute !== undefined ? { targetRoute: doubleScrubText(targetRoute, 120) } : {}),
		...(expected
			? {
					expected: Object.fromEntries(
						Object.entries(expected).map(([key, value]) => [key, scrubValue(value)]),
					),
				}
			: {}),
	};
}
