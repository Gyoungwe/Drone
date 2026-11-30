import type { ClassifierQuestion } from "../session-engine/sdk";

/**
 * Every question the host may put to the decision model, in one place.
 * Callers ask by id; they cannot compose a question or add a field to send.
 */

export type DecisionKind = "bool" | "choice" | "score";
export type DecisionValue = boolean | string | number;
/** Caller-side values a fallback may read (e.g. a bot's default memory layer). Never sent. */
export type DecisionDefaults = Readonly<Record<string, string>>;

export interface DecisionQuestionSpec {
	readonly kind: DecisionKind;
	/** Who asks and why; documentation only. */
	readonly purpose: string;
	/** Sub-questions sent together in one request; all of them have `kind`. */
	readonly questions: Readonly<Record<string, ClassifierQuestion>>;
	/** The only fields that may leave the machine, each with its maximum length in characters. */
	readonly egress: Readonly<Record<string, number>>;
	/** Minimum confidence for every answer; anything below falls back as a whole. */
	readonly threshold: number;
	/** Deterministic answers used when the model is off, fails or is unsure. At least as strict as the model. */
	readonly fallback: (defaults: DecisionDefaults) => Readonly<Record<string, DecisionValue>>;
}

function riskQuestion(instructions: string, yes: string): ClassifierQuestion {
	return {
		type: "bool",
		instructions,
		criteria: { true: yes, false: "No; the command has no such effect" },
	};
}

const TOOL_RISK: DecisionQuestionSpec = {
	kind: "bool",
	purpose:
		"Permission gate: a side-effect call the rules allow is asked about once more; any confident yes turns it into a user prompt.",
	questions: {
		deletesFiles: riskQuestion(
			"Will running this command delete, truncate or overwrite existing files or directories?",
			"Yes; files may be deleted or overwritten",
		),
		changesRemote: riskQuestion(
			"Will running this command change state on a remote machine or service (push, deploy, upload, remote write)?",
			"Yes; remote state changes",
		),
		usesBilledCompute: riskQuestion(
			"Will running this command start or consume billed compute time (cloud jobs, clusters, paid APIs)?",
			"Yes; billed compute is used",
		),
		irreversible: riskQuestion(
			"Is the effect of this command hard or impossible to undo?",
			"Yes; it cannot easily be undone",
		),
	},
	egress: { toolName: 64, command: 2000 },
	threshold: 0.8,
	// Unsure or failing means "risky": the call is asked, never silently allowed.
	fallback: () => ({ deletesFiles: true, changesRemote: true, usesBilledCompute: true, irreversible: true }),
};

const BOT_DISPATCH: DecisionQuestionSpec = {
	kind: "choice",
	purpose: "Main bot: should a request be handed to one of the listed specialist bots? (not wired yet)",
	questions: {
		route: {
			type: "choice",
			instructions: "Decide who should handle the user's request.",
			criteria: {
				main: "The main bot handles the request itself",
				delegate: "A specialist bot from the candidate list is clearly better suited",
			},
		},
	},
	egress: { request: 1000, candidates: 1000 },
	threshold: 0.7,
	fallback: () => ({ route: "main" }),
};

const MEMORY_LAYER: DecisionQuestionSpec = {
	kind: "choice",
	purpose: "Memory save: which layer a memory belongs to, judged from its title only (not wired yet)",
	questions: {
		layer: {
			type: "choice",
			instructions: "Decide where this memory should be kept.",
			criteria: {
				project: "Only useful inside the current project",
				global: "Useful across all of the user's projects",
			},
		},
	},
	egress: { title: 200, kind: 64 },
	threshold: 0.7,
	fallback: (defaults) => ({ layer: defaults.defaultLayer === "global" ? "global" : "project" }),
};

const MEMORY_SENSITIVE: DecisionQuestionSpec = {
	kind: "bool",
	purpose: "Memory save: does the memory look sensitive, judged from its title only (not wired yet)",
	questions: {
		sensitive: {
			type: "bool",
			instructions:
				"Does this memory appear to contain sensitive data (credentials, personal or patient data)?",
			criteria: { true: "Yes; it may be sensitive", false: "No sensitive data" },
		},
	},
	egress: { title: 200, kind: 64 },
	threshold: 0.8,
	fallback: () => ({ sensitive: true }),
};

const ROUTINE_SCREENING: DecisionQuestionSpec = {
	kind: "score",
	purpose:
		"Routine task: how relevant a paper is to the project topic; low scores are not pushed (not wired yet)",
	questions: {
		relevance: {
			type: "score",
			instructions: "Score how relevant the paper is to the research topic.",
			criteria: ["unrelated", "loosely related", "directly relevant"],
		},
	},
	egress: { topic: 300, title: 300, abstract: 2000 },
	threshold: 0.6,
	fallback: () => ({ relevance: 0 }),
};

export const DECISION_QUESTIONS = {
	"tool-risk.v1": TOOL_RISK,
	"bot-dispatch.v1": BOT_DISPATCH,
	"memory-layer.v1": MEMORY_LAYER,
	"memory-sensitive.v1": MEMORY_SENSITIVE,
	"routine-screening.v1": ROUTINE_SCREENING,
} as const satisfies Record<string, DecisionQuestionSpec>;

export type DecisionQuestionId = keyof typeof DECISION_QUESTIONS;

export function isDecisionQuestionId(id: string): id is DecisionQuestionId {
	return Object.hasOwn(DECISION_QUESTIONS, id);
}
