import { createHash } from "node:crypto";
import type { ClassifierContext } from "../session-engine/sdk";
import { DECISION_QUESTIONS, type DecisionQuestionId } from "./questions";

/** What leaves the machine for one question, and what was cut on the way. */
export interface DecisionEgress {
	readonly context: ClassifierContext;
	/** Input fields dropped because the question does not declare them or they are not text. */
	readonly dropped: readonly string[];
	/** Declared fields cut to their length limit. */
	readonly truncated: readonly string[];
}

/**
 * The exact classifier context a question sends for an input. Only fields the question declares,
 * only strings, each cut to its limit; everything else is dropped and counted.
 * Pure: tests use it to see what would be sent.
 */
export function decisionEgress(
	questionId: DecisionQuestionId,
	input: Readonly<Record<string, unknown>>,
): DecisionEgress {
	const spec = DECISION_QUESTIONS[questionId];
	const state: Record<string, string> = {};
	const dropped: string[] = [];
	const truncated: string[] = [];
	for (const [field, value] of Object.entries(input)) {
		const limit = Object.hasOwn(spec.egress, field) ? spec.egress[field] : undefined;
		if (limit === undefined || typeof value !== "string") {
			dropped.push(field);
			continue;
		}
		if (value.length > limit) truncated.push(field);
		state[field] = value.slice(0, limit);
	}
	return { context: { state, questions: { ...spec.questions } }, dropped, truncated };
}

/** Hash and size of the state sent; the trail keeps these instead of the text. */
export function egressFingerprint(context: ClassifierContext): { sha256: string; chars: number } {
	const text = JSON.stringify(context.state);
	return { sha256: createHash("sha256").update(text).digest("hex"), chars: text.length };
}
