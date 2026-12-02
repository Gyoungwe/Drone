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
	/** Deterministic answers used when the model is off, fails or is unsure; never looser than the host's rule without the model. */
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
		"Connection probe and transport fixture only (decision-point testConnection). The permission-gate landing that asked the user on a yes was retired in T727.",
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

/**
 * Main bot delegation: the bots and playbooks a request may be handed to. A fixed set, so callers
 * cannot compose options; the landing only suggests a route that is dispatchable right now.
 */
export const DISPATCH_ROUTES = {
	"literature/literature-quick-check": { botId: "literature", playbook: "literature-quick-check" },
	"literature/literature-close-reading": { botId: "literature", playbook: "literature-close-reading" },
	"literature/literature-systematic-review": {
		botId: "literature",
		playbook: "literature-systematic-review",
	},
	"knowledge/knowledge-search-check": { botId: "knowledge", playbook: "knowledge-search-check" },
	"knowledge/knowledge-wiki-proposal": { botId: "knowledge", playbook: "knowledge-wiki-proposal" },
	"knowledge/knowledge-explainer": { botId: "knowledge", playbook: "knowledge-explainer" },
	"analysis/differential-expression": { botId: "analysis", playbook: "differential-expression" },
	"review/result-review": { botId: "review", playbook: "result-review" },
} as const satisfies Record<string, { botId: string; playbook: string }>;
export type DispatchRoute = keyof typeof DISPATCH_ROUTES;
/** The "do not delegate" answer; also the fallback (no suggestion, as without the model). */
export const NO_DISPATCH = "none";

const BOT_DISPATCH: DecisionQuestionSpec = {
	kind: "choice",
	purpose:
		"Main bot: which bot's playbook a user request should be handed to, if any; only shown to the main bot as a suggestion",
	questions: {
		route: {
			type: "choice",
			instructions:
				"Decide whether the user's request should be handed to one of the candidate bot playbooks, and to which one. Only choose a candidate that is listed as available.",
			criteria: {
				[NO_DISPATCH]: "No delegation: the main bot answers or handles it itself",
				"literature/literature-quick-check":
					"The literature bot's quick-check playbook: checking one claim or question against cited sources",
				"literature/literature-close-reading":
					"The literature bot's close-reading playbook: reading one paper closely, with a candidate research note",
				"literature/literature-systematic-review":
					"The literature bot's systematic-review playbook: searching and screening literature into a candidate list",
				"knowledge/knowledge-search-check":
					"The knowledge bot's search-and-check playbook: checking an answer or claim against the knowledge base",
				"knowledge/knowledge-wiki-proposal":
					"The knowledge bot's Wiki proposal playbook: drafting Wiki changes for the user to approve",
				"knowledge/knowledge-explainer":
					"The knowledge bot's explainer playbook: drafting an explanation grounded in the knowledge base",
				"analysis/differential-expression":
					"The analysis bot's differential-expression playbook: a two-group differential expression analysis on registered count data",
				"review/result-review":
					"The review bot's result-review playbook: checking analysis result files before they are delivered",
			},
		},
	},
	egress: { request: 1000, candidates: 2400 },
	threshold: 0.7,
	fallback: () => ({ route: NO_DISPATCH }),
};

const MEMORY_LAYER: DecisionQuestionSpec = {
	kind: "choice",
	purpose:
		"Memory save: which layer a memory belongs to, or none, judged from its type and title only (the body never leaves)",
	questions: {
		layer: {
			type: "choice",
			instructions: "Decide where this memory should be kept, or whether it should not be kept at all.",
			criteria: {
				project: "Only useful inside the current project",
				global: "Useful across all of the user's projects",
				skip: "Not worth keeping as a durable memory",
			},
		},
	},
	egress: { title: 200, kind: 64 },
	threshold: 0.7,
	// The deterministic placement the caller computed (decideMemoryPlacement); the landing keeps it.
	fallback: (defaults) => ({
		layer: defaults.layer === "global" || defaults.layer === "skip" ? defaults.layer : "project",
	}),
};

const MEMORY_SENSITIVE: DecisionQuestionSpec = {
	kind: "bool",
	purpose:
		"Memory save: does the memory look sensitive, judged from its type and title only (the body never leaves)",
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
	// The deterministic rule never flags a memory; only a confident model answer may add the flag.
	fallback: () => ({ sensitive: false }),
};

/** Routine screening: a score below this is not run (the score and this threshold go into the dispatch log). */
export const ROUTINE_RUN_MIN_SCORE = 0.4;

const ROUTINE_SCREENING: DecisionQuestionSpec = {
	kind: "score",
	purpose:
		"Host dispatcher: is a scheduled routine worth running and pushing now; a low score skips this run",
	questions: {
		worth: {
			type: "score",
			instructions:
				"Score whether this scheduled routine is worth running now and pushing its results to the user.",
			criteria: ["not worth running", "unclear", "worth running"],
		},
	},
	egress: { bot: 64, routine: 80, goal: 400 },
	threshold: 0.6,
	// Fallback = the rule without the model: run as scheduled.
	fallback: () => ({ worth: 1 }),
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
