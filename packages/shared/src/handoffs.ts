import { type Static, Type } from "typebox";
import { BotSourceSchema } from "./bots-schemas";
import { DispatchSourceSchema } from "./dispatch";
import {
	HANDOFF_CANDIDATES_MAX,
	HandoffAdoptionSchema,
	HandoffCandidateSchema,
	HandoffEvidenceSchema,
} from "./handoff-evidence";

/** 任务书五项各自的长度上限（字符）。 */
export const HANDOFF_BRIEF_MAX = 4000;
/** 任务书五项的固定顺序（校验原因码、首条消息的小标题都按它）。 */
export const HANDOFF_BRIEF_FIELDS = ["goal", "scope", "acceptance", "verification", "deliverables"] as const;
export type HandoffBriefField = (typeof HANDOFF_BRIEF_FIELDS)[number];

const briefText = (description: string) =>
	Type.String({ minLength: 1, maxLength: HANDOFF_BRIEF_MAX, description });
const briefSectionText = (description: string) => Type.String({ maxLength: HANDOFF_BRIEF_MAX, description });

export const HandoffBriefSchema = Type.Object(
	{
		goal: briefText("What the bot must answer"),
		scope: briefSectionText("What it may use (data, versions, limits)"),
		acceptance: briefSectionText("What counts as done"),
		verification: briefSectionText("How the result is checked"),
		deliverables: briefSectionText("What it must hand back"),
	},
	{ additionalProperties: false },
);
export type HandoffBrief = Static<typeof HandoffBriefSchema>;

const optionalBriefText = (description: string) =>
	Type.Optional(Type.String({ maxLength: HANDOFF_BRIEF_MAX, description }));

export const HandoffBriefInputSchema = Type.Object(
	{
		goal: optionalBriefText("What the bot must answer (required for numbered bots)"),
		scope: optionalBriefText("What it may use: data, versions, limits (required for numbered bots)"),
		acceptance: optionalBriefText("What counts as done (required for numbered bots)"),
		verification: optionalBriefText("How the result will be checked (required for numbered bots)"),
		deliverables: optionalBriefText("What it must hand back (required for numbered bots)"),
	},
	{ additionalProperties: false },
);
export type HandoffBriefInput = Static<typeof HandoffBriefInputSchema>;

export const HandoffVerdictSchema = Type.Union([
	Type.Literal("pass"),
	Type.Literal("issue"),
	Type.Literal("blocked"),
]);
export type HandoffVerdict = Static<typeof HandoffVerdictSchema>;

export const HandoffFindingSchema = Type.Object(
	{
		summary: Type.String({ minLength: 1, maxLength: 2000 }),
		evidence: Type.Array(HandoffEvidenceSchema, { minItems: 1 }),
	},
	{ additionalProperties: false },
);
export type HandoffFinding = Static<typeof HandoffFindingSchema>;

export const HandoffDroppedFindingSchema = Type.Object(
	{
		index: Type.Integer({ minimum: 0 }),
		summary: Type.String(),
		reason: Type.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);
export type HandoffDroppedFinding = Static<typeof HandoffDroppedFindingSchema>;

export const HandoffQuestionSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 80 }),
		question: Type.String({ minLength: 1, maxLength: 1000 }),
		reason: Type.String({ maxLength: 1000 }),
	},
	{ additionalProperties: false },
);
export type HandoffQuestion = Static<typeof HandoffQuestionSchema>;

export const HandoffHostReasonSchema = Type.Union([
	Type.Literal("no-report"),
	Type.Literal("run-interrupted"),
	Type.Literal("run-failed"),
	Type.Literal("run-aborted"),
]);
export type HandoffHostReason = Static<typeof HandoffHostReasonSchema>;

export const HandoffStepStatusSchema = Type.Union([
	Type.Literal("done"),
	Type.Literal("skipped"),
	Type.Literal("blocked"),
]);
export type HandoffStepStatus = Static<typeof HandoffStepStatusSchema>;

export const HandoffStepSchema = Type.Object(
	{
		n: Type.Integer({ minimum: 1 }),
		status: HandoffStepStatusSchema,
		note: Type.Optional(Type.String({ maxLength: 1000 })),
	},
	{ additionalProperties: false },
);
export type HandoffStep = Static<typeof HandoffStepSchema>;

export const HandoffStepsSummarySchema = Type.Object(
	{
		reported: Type.Integer({ minimum: 0 }),
		done: Type.Integer({ minimum: 0 }),
		skipped: Type.Integer({ minimum: 0 }),
		blocked: Type.Integer({ minimum: 0 }),
		expected: Type.Optional(Type.Integer({ minimum: 0 })),
		missingSteps: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
		incomplete: Type.Boolean(),
		incompleteReason: Type.Optional(Type.String({ maxLength: 500 })),
	},
	{ additionalProperties: false },
);
export type HandoffStepsSummary = Static<typeof HandoffStepsSummarySchema>;

export const HandoffReportSchema = Type.Object(
	{
		verdict: HandoffVerdictSchema,
		author: Type.Union([Type.Literal("bot"), Type.Literal("host")]),
		hostReason: Type.Optional(HandoffHostReasonSchema),
		summary: Type.String({ maxLength: 4000 }),
		evidence: Type.Array(HandoffEvidenceSchema),
		findings: Type.Array(HandoffFindingSchema),
		questions: Type.Array(HandoffQuestionSchema),
		droppedFindings: Type.Integer({ minimum: 0 }),
		dropped: Type.Array(HandoffDroppedFindingSchema),
		submissions: Type.Integer({ minimum: 0 }),
		submittedAt: Type.Number(),
		candidates: Type.Optional(Type.Array(HandoffCandidateSchema, { maxItems: HANDOFF_CANDIDATES_MAX })),
		steps: Type.Optional(Type.Array(HandoffStepSchema)),
		stepsSummary: Type.Optional(HandoffStepsSummarySchema),
	},
	{ additionalProperties: false },
);
export type HandoffReport = Static<typeof HandoffReportSchema>;

export const HANDOFF_HISTORY_MAX = 8;

export const HandoffHistoryEntrySchema = Type.Object(
	{
		verdict: HandoffVerdictSchema,
		author: Type.Union([Type.Literal("bot"), Type.Literal("host")]),
		hostReason: Type.Optional(HandoffHostReasonSchema),
		summary: Type.String({ maxLength: 4000 }),
		evidenceCount: Type.Integer({ minimum: 0 }),
		droppedFindings: Type.Integer({ minimum: 0 }),
		submittedAt: Type.Number(),
	},
	{ additionalProperties: false },
);
export type HandoffHistoryEntry = Static<typeof HandoffHistoryEntrySchema>;

export const HandoffGateRefSchema = Type.Object(
	{ ref: Type.String({ minLength: 1, maxLength: 200 }), at: Type.Number() },
	{ additionalProperties: false },
);
export type HandoffGateRef = Static<typeof HandoffGateRefSchema>;

export const HandoffReviewFileSchema = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
		bytes: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type HandoffReviewFile = Static<typeof HandoffReviewFileSchema>;
export const HANDOFF_REVIEW_FILES_MAX = 32;
export const HANDOFF_REVIEW_LINKS_MAX = 64;

export const HandoffIndependenceSchema = Type.Object(
	{
		requesterModel: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		reviewerModel: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		independent: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export type HandoffIndependence = Static<typeof HandoffIndependenceSchema>;

export const DELIVERY_GATE_REASONS = [
	"no-review",
	"not-in-scope",
	"not-review-bot",
	"review-pending",
	"review-issue",
	"review-blocked",
	"review-host-recorded",
	"changed-after-review",
	"review-unverifiable",
	"analysis-unverifiable",
	"analysis-unrecorded",
	"signing-unavailable",
] as const;
export type DeliveryGateReason = (typeof DELIVERY_GATE_REASONS)[number];

export const HandoffTriggerSchema = Type.Object(
	{
		by: Type.Literal("host"),
		source: DispatchSourceSchema,
		triggerId: Type.String({ minLength: 1, maxLength: 400 }),
		taskId: Type.String({ minLength: 1, maxLength: 80 }),
	},
	{ additionalProperties: false },
);
export type HandoffTrigger = Static<typeof HandoffTriggerSchema>;

export const HandoffHandledSchema = Type.Object(
	{ at: Type.Number(), submittedAt: Type.Number() },
	{ additionalProperties: false },
);
export type HandoffHandled = Static<typeof HandoffHandledSchema>;

/** 一份交接（每次派发一份文件）。handoffId 与运行索引的 runId 相同。 */
export const HandoffRecordSchema = Type.Object(
	{
		v: Type.Literal(1),
		handoffId: Type.String({ minLength: 1 }),
		runId: Type.String({ minLength: 1 }),
		taskId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		fromBotId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		toBotId: Type.String({ minLength: 1 }),
		toBotName: Type.String(),
		parentSessionId: Type.Optional(Type.String({ minLength: 1 })),
		childSessionId: Type.Optional(Type.String({ minLength: 1 })),
		projectDir: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		task: Type.String(),
		brief: HandoffBriefSchema,
		createdAt: Type.Number(),
		updatedAt: Type.Number(),
		reminded: Type.Boolean(),
		report: Type.Optional(HandoffReportSchema),
		history: Type.Array(HandoffHistoryEntrySchema, { maxItems: HANDOFF_HISTORY_MAX }),
		verdictChanged: Type.Boolean(),
		everFlagged: Type.Boolean(),
		gateRefs: Type.Array(HandoffGateRefSchema),
		toBotSource: Type.Optional(BotSourceSchema),
		resultDir: Type.Optional(Type.String({ minLength: 1 })),
		reviewFiles: Type.Optional(Type.Array(HandoffReviewFileSchema, { maxItems: HANDOFF_REVIEW_FILES_MAX })),
		independence: Type.Optional(HandoffIndependenceSchema),
		reviewRuns: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), { maxItems: HANDOFF_REVIEW_LINKS_MAX }),
		),
		signature: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
		signatureValid: Type.Optional(Type.Boolean()),
		trigger: Type.Optional(HandoffTriggerSchema),
		handled: Type.Optional(HandoffHandledSchema),
		adoptions: Type.Optional(Type.Array(HandoffAdoptionSchema, { maxItems: HANDOFF_CANDIDATES_MAX })),
	},
	{ additionalProperties: false },
);
export type HandoffRecord = Static<typeof HandoffRecordSchema>;

export interface HandoffPage {
	handoffs: HandoffRecord[];
	total: number;
	offset: number;
}

export type HandoffQuery =
	| { botId: string; offset?: number; limit?: number }
	| { parentSessionId: string; offset?: number; limit?: number };

export interface HandoffChanged {
	handoff: HandoffRecord;
}
