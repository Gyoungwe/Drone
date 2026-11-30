import { type Static, Type } from "typebox";
import { BotSourceSchema } from "./bots";
import { defineDomain } from "./define";
import { DispatchSourceSchema } from "./dispatch";
import { type SigningStatus, SigningStatusSchema } from "./signing";

/**
 * 交接记录（B3）：派给有编号的 bot 时写一份任务书，bot 干完用 `handoff_report` 交一份回报。
 * 一次派发（一个运行 id）对应一份交接；回报结论只有三种，每种都要带依据。
 * 界面上的叫法：任务书、要回答 / 用什么 / 合格标准 / 怎么核对 / 要交回、通过 / 有疑点 / 卡住了、依据。
 */

/** 任务书五项各自的长度上限（字符）。 */
export const HANDOFF_BRIEF_MAX = 4000;
/** 任务书五项的固定顺序（校验原因码、首条消息的小标题都按它）。 */
export const HANDOFF_BRIEF_FIELDS = ["goal", "scope", "acceptance", "verification", "deliverables"] as const;
export type HandoffBriefField = (typeof HANDOFF_BRIEF_FIELDS)[number];

const briefText = (description: string) =>
	Type.String({ minLength: 1, maxLength: HANDOFF_BRIEF_MAX, description });

/** 落库的任务书：五项必填非空。 */
export const HandoffBriefSchema = Type.Object(
	{
		goal: briefText("What the bot must answer"),
		scope: briefText("What it may use (data, versions, limits)"),
		acceptance: briefText("What counts as done"),
		verification: briefText("How the result is checked"),
		deliverables: briefText("What it must hand back"),
	},
	{ additionalProperties: false },
);
export type HandoffBrief = Static<typeof HandoffBriefSchema>;

const optionalBriefText = (description: string) =>
	Type.Optional(Type.String({ maxLength: HANDOFF_BRIEF_MAX, description }));

/**
 * 派发入口收到的任务书：五项都可缺，由宿主按「派给有编号的 bot 时必填非空」校验并给出稳定原因码
 * （`handoff-brief-incomplete`），而不是让 schema 先拒。
 */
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

/** 每种依据都带给人看的短语 label（「样本信息表 第 7 行」）；bot 没写时宿主按定位字段生成。 */
const label = Type.String({ minLength: 1, maxLength: 160 });

export const HandoffEvidenceSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("file"),
			label,
			/** 相对这次工作的工作目录（宿主只收工作目录或已授权根目录内的文件）。 */
			path: Type.String({ minLength: 1 }),
			line: Type.Optional(Type.Integer({ minimum: 1 })),
			column: Type.Optional(Type.Integer({ minimum: 1 })),
			sheet: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
			row: Type.Optional(Type.Integer({ minimum: 1 })),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("contract"),
			label,
			ref: Type.Object(
				{
					kind: Type.String({ minLength: 1, maxLength: 80 }),
					id: Type.String({ minLength: 1, maxLength: 200 }),
					revision: Type.Optional(Type.Integer({ minimum: 0 })),
					contentHash: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
				},
				{ additionalProperties: false },
			),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("check"),
			label,
			tool: Type.String({ minLength: 1, maxLength: 120 }),
			item: Type.String({ minLength: 1, maxLength: 200 }),
			outcome: Type.String({ minLength: 1, maxLength: 200 }),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{ kind: Type.Literal("receipt"), label, id: Type.String({ minLength: 1, maxLength: 200 }) },
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("output"),
			label,
			command: Type.String({ minLength: 1, maxLength: 1000 }),
			/** 节选：宿主截到 HANDOFF_EXCERPT_MAX 字符，truncated 标明是否截过。 */
			excerpt: Type.String({ minLength: 1 }),
			truncated: Type.Boolean(),
			/** 模型提交的完整节选（截断前）的 sha256。 */
			sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
		},
		{ additionalProperties: false },
	),
]);
export type HandoffEvidence = Static<typeof HandoffEvidenceSchema>;
/** 命令输出节选的保存上限（字符），超出截断并标 truncated。 */
export const HANDOFF_EXCERPT_MAX = 1000;

export const HandoffFindingSchema = Type.Object(
	{
		summary: Type.String({ minLength: 1, maxLength: 2000 }),
		evidence: Type.Array(HandoffEvidenceSchema, { minItems: 1 }),
	},
	{ additionalProperties: false },
);
export type HandoffFinding = Static<typeof HandoffFindingSchema>;

/** 被丢弃的意见（只留前几条的摘要与原因，计数另记）。 */
export const HandoffDroppedFindingSchema = Type.Object(
	{
		index: Type.Integer({ minimum: 0 }),
		summary: Type.String(),
		reason: Type.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);
export type HandoffDroppedFinding = Static<typeof HandoffDroppedFindingSchema>;

/** 卡住时要用户回答的问题（同计算预检的待答问题，去掉 severity）。 */
export const HandoffQuestionSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 80 }),
		question: Type.String({ minLength: 1, maxLength: 1000 }),
		reason: Type.String({ maxLength: 1000 }),
	},
	{ additionalProperties: false },
);
export type HandoffQuestion = Static<typeof HandoffQuestionSchema>;

/** 宿主代写回报的原因：没交回报 / 工作中断 / 工作失败 / 被中止。 */
export const HandoffHostReasonSchema = Type.Union([
	Type.Literal("no-report"),
	Type.Literal("run-interrupted"),
	Type.Literal("run-failed"),
	Type.Literal("run-aborted"),
]);
export type HandoffHostReason = Static<typeof HandoffHostReasonSchema>;

export const HandoffReportSchema = Type.Object(
	{
		verdict: HandoffVerdictSchema,
		/** bot = 子 bot 经 handoff_report 交的；host = 宿主代记（不是 bot 的结论）。 */
		author: Type.Union([Type.Literal("bot"), Type.Literal("host")]),
		hostReason: Type.Optional(HandoffHostReasonSchema),
		summary: Type.String({ maxLength: 4000 }),
		evidence: Type.Array(HandoffEvidenceSchema),
		findings: Type.Array(HandoffFindingSchema),
		questions: Type.Array(HandoffQuestionSchema),
		/** 最后一次合格提交里因没有合格依据被丢弃的意见条数。 */
		droppedFindings: Type.Integer({ minimum: 0 }),
		dropped: Type.Array(HandoffDroppedFindingSchema),
		/** 这次工作里合格提交的次数（以最后一次为准）。 */
		submissions: Type.Integer({ minimum: 0 }),
		submittedAt: Type.Number(),
	},
	{ additionalProperties: false },
);
export type HandoffReport = Static<typeof HandoffReportSchema>;

/** 每份交接最多留几条提交历史（bot 合格提交 + 宿主代记）；满了不再接受重交。 */
export const HANDOFF_HISTORY_MAX = 8;

/** 提交历史的一条（只追加）：每次合格提交与宿主代记各一条。 */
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

/** 派给审核 bot 的「要复核的文件」：路径与内容哈希都由宿主在派活时算好写进来，模型填不了。 */
export const HandoffReviewFileSchema = Type.Object(
	{
		/** 解析符号链接后的绝对路径。 */
		path: Type.String({ minLength: 1 }),
		sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
		bytes: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type HandoffReviewFile = Static<typeof HandoffReviewFileSchema>;
/** 一次派活最多复核几份文件。 */
export const HANDOFF_REVIEW_FILES_MAX = 32;
/** 一份分析交接最多记住多少次复核（超出时丢最早的）。 */
export const HANDOFF_REVIEW_LINKS_MAX = 64;

/**
 * 复核的独立性（派给审核 bot 时宿主记下）：请求方与审核方的模型是否同一提供方。
 * 同一提供方时不拦，只标明「不是独立复核」；取不到请求方模型时也算不独立。
 */
export const HandoffIndependenceSchema = Type.Object(
	{
		requesterModel: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		reviewerModel: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		independent: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export type HandoffIndependence = Static<typeof HandoffIndependenceSchema>;

/**
 * 交付闸门拒绝一份分析结果的原因（界面按它出文案）。归成三类给人看：
 * 没有复核记录（no-review / not-in-scope / not-review-bot / review-pending）、
 * 复核结论是有疑点或卡住了（review-issue / review-blocked / review-host-recorded）、
 * 复核之后文件被改过（changed-after-review）。T666 加了无法核对的四种：复核记录或分析记录的签名无效
 * （review-unverifiable / analysis-unverifiable）、结果目录里的文件找不到登记它的分析记录（analysis-unrecorded）、
 * 这台电脑没有可用的系统钥匙串（signing-unavailable）。
 */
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
		/** 课题台账的任务（本单不接台账，恒为 null）。 */
		taskId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		/** 派活的一方（父会话的 bot 身份；取不到时为 null）。 */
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
		/** 宿主在这次工作里提醒过它交回报（最多一次）。 */
		reminded: Type.Boolean(),
		/** 当前回报：最后一次合格的提交（或宿主代记）。 */
		report: Type.Optional(HandoffReportSchema),
		/** 提交历史（只追加，旧到新，最多 HANDOFF_HISTORY_MAX 条）。 */
		history: Type.Array(HandoffHistoryEntrySchema, { maxItems: HANDOFF_HISTORY_MAX }),
		/** 历史里的结论前后不一致（例如有疑点后改成通过）。 */
		verdictChanged: Type.Boolean(),
		/** 历史里出现过「有疑点」或「卡住了」。 */
		everFlagged: Type.Boolean(),
		/** 被交付闸门引用过（非空则永久保留，不随运行索引淘汰）。 */
		gateRefs: Type.Array(HandoffGateRefSchema),
		/** 接收方定义的来源（审核 bot 只认随包自带的那份）；旧记录没有。 */
		toBotSource: Type.Optional(BotSourceSchema),
		/** 分析 bot 这次工作的结果目录（宿主建、宿主登记的绝对路径）；交付闸门按它认分析结果。 */
		resultDir: Type.Optional(Type.String({ minLength: 1 })),
		/** 派给审核 bot 时宿主写进任务书范围的文件与哈希。 */
		reviewFiles: Type.Optional(Type.Array(HandoffReviewFileSchema, { maxItems: HANDOFF_REVIEW_FILES_MAX })),
		/** 派给审核 bot 时：是否独立复核。 */
		independence: Type.Optional(HandoffIndependenceSchema),
		/** 分析交接：复核过这次结果的交接编号（派给审核 bot 时宿主追加，旧到新，最多 HANDOFF_REVIEW_LINKS_MAX 个）。 */
		reviewRuns: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), { maxItems: HANDOFF_REVIEW_LINKS_MAX }),
		),
		/** 宿主签名（只在磁盘上；读出时去掉，不经 IPC 给界面）。 */
		signature: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
		/** 读出时宿主核对签名的结果；false = 可能在 Drone 之外被改过，交付闸门不认它（界面可据此标出）。 */
		signatureValid: Type.Optional(Type.Boolean()),
		/** 宿主分派器起的工作（T663）：派活方是宿主（fromBotId 为 null），标明来源与触发编号。 */
		trigger: Type.Optional(HandoffTriggerSchema),
		/** 用户标为「已处理」（T671）：只对提交时间为 submittedAt 的那份回报有效，bot 重交后重新算等你定。 */
		handled: Type.Optional(HandoffHandledSchema),
	},
	{ additionalProperties: false },
);
export type HandoffRecord = Static<typeof HandoffRecordSchema>;

export const HandoffPageSchema = Type.Object(
	{
		handoffs: Type.Array(HandoffRecordSchema),
		total: Type.Integer({ minimum: 0 }),
		offset: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type HandoffPage = Static<typeof HandoffPageSchema>;

const RUN_ID = Type.String({ minLength: 1, maxLength: 80, pattern: "^[A-Za-z0-9_-]+$" });
const page = {
	offset: Type.Optional(Type.Integer({ minimum: 0 })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
};
/** 按 bot 或按父会话分页列出（新到旧），二选一。 */
const HandoffQuerySchema = Type.Union([
	Type.Object({ botId: Type.String({ minLength: 1 }), ...page }, { additionalProperties: false }),
	Type.Object({ parentSessionId: Type.String({ minLength: 1 }), ...page }, { additionalProperties: false }),
]);
export type HandoffQuery = Static<typeof HandoffQuerySchema>;

/** 交接变化事件：派发、回报、宿主代记、闸门引用时整条推送（闸门引用只在后端标记，渲染端只读）。 */
export const HandoffChangedSchema = Type.Object(
	{ handoff: HandoffRecordSchema },
	{ additionalProperties: false },
);
export type HandoffChanged = Static<typeof HandoffChangedSchema>;

export const HandoffsContract = defineDomain("handoffs", {
	methods: {
		get: { args: Type.Tuple([RUN_ID]), result: Type.Union([HandoffRecordSchema, Type.Null()]) },
		list: { args: Type.Tuple([HandoffQuerySchema]), result: HandoffPageSchema },
		/** 用户把一份回报标为已处理（只认主窗口主框架）；宿主重签整份记录。 */
		markHandled: { args: Type.Tuple([RUN_ID]), result: HandoffRecordSchema },
		signingStatus: { args: Type.Tuple([]), result: SigningStatusSchema },
		/**
		 * 重置签名密钥（只认主窗口主框架，必须带 confirm）：删掉解不开的密钥文件、生成新密钥。
		 * 所有已有交接记录随之无法核对（交付闸门不再认它们）。
		 */
		resetSigningKey: {
			args: Type.Tuple([Type.Object({ confirm: Type.Literal(true) }, { additionalProperties: false })]),
			result: SigningStatusSchema,
		},
	},
	events: { changed: HandoffChangedSchema },
});

export interface HandoffsApi {
	/** 按运行 id（= 交接 id）取一份交接；没有则 null。 */
	getHandoff(runId: string): Promise<HandoffRecord | null>;
	/** 按 bot 或按父会话分页列出（新到旧）。 */
	listHandoffs(query: HandoffQuery): Promise<HandoffPage>;
	onHandoffChanged(cb: (event: HandoffChanged) => void): () => void;
	/** 把一份回报标为已处理（只认主窗口主框架）。 */
	markHandoffHandled(runId: string): Promise<HandoffRecord>;
	/** 宿主签名是否可用、不可用的原因。 */
	getSigningStatus(): Promise<SigningStatus>;
	/** 重置签名密钥（二次确认后才调用）：已有交接记录全部变为无法核对。 */
	resetSigningKey(input: { confirm: true }): Promise<SigningStatus>;
}
