import { createHash } from "node:crypto";
import type { ClassifierContext } from "../session-engine/sdk";
import { DECISION_QUESTIONS, type DecisionQuestionId } from "./questions";
import { type ScrubKind, scrubCommand } from "./scrub";

/** Fields holding shell text; scrubbed (see scrub.ts) before they are cut to their limit. */
const SCRUBBED_FIELDS: ReadonlySet<string> = new Set(["command"]);

/** What leaves the machine for one question, and what was cut on the way. */
export interface DecisionEgress {
	readonly context: ClassifierContext;
	/** Input fields dropped because the question does not declare them or they are not text. */
	readonly dropped: readonly string[];
	/** Declared fields cut to their length limit. */
	readonly truncated: readonly string[];
	/** Replacements made by scrubbing, by kind; the replaced text is not kept. */
	readonly scrubbed: Readonly<Partial<Record<ScrubKind, number>>>;
}

/**
 * The exact classifier context a question sends for an input. Only fields the question declares,
 * only strings, shell text scrubbed and then each cut to its limit; everything else is dropped and counted.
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
	const scrubbed: Partial<Record<ScrubKind, number>> = {};
	for (const [field, value] of Object.entries(input)) {
		const limit = Object.hasOwn(spec.egress, field) ? spec.egress[field] : undefined;
		if (limit === undefined || typeof value !== "string") {
			dropped.push(field);
			continue;
		}
		const clean = SCRUBBED_FIELDS.has(field) ? scrubCommand(value) : { text: value, counts: {} };
		for (const [kind, n] of Object.entries(clean.counts) as [ScrubKind, number][])
			scrubbed[kind] = (scrubbed[kind] ?? 0) + n;
		if (clean.text.length > limit) truncated.push(field);
		state[field] = clean.text.slice(0, limit);
	}
	return { context: { state, questions: { ...spec.questions } }, dropped, truncated, scrubbed };
}

/** Hash and size of the state sent; the trail keeps these instead of the text. */
export function egressFingerprint(context: ClassifierContext): { sha256: string; chars: number } {
	const text = JSON.stringify(context.state);
	return { sha256: createHash("sha256").update(text).digest("hex"), chars: text.length };
}
