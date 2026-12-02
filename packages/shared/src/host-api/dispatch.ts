import { type Static, Type } from "typebox";
import { type ClientOf, defineDomain } from "./define";

/**
 * 宿主分派器（T663）：宿主替 bot 起一次后台工作。触发来源是枚举；以后加来源只加枚举值。
 * 渲染端只读：留痕分页、追赶摘要、日程预览；「看过了」与「处理掉一件等你定的事」只认主窗口主框架。
 */
export const DISPATCH_SOURCES = ["channel", "schedule"] as const;
export const DispatchSourceSchema = Type.Union([Type.Literal("channel"), Type.Literal("schedule")]);
export type DispatchSource = (typeof DISPATCH_SOURCES)[number];

/**
 * 留痕事件的种类（每个决定一行，只追加）。
 * received 落库；queued 名额不够排队；awaiting-confirmation 等用户确认非自带 bot；started 已起工作；
 * completed / failed 工作结束；skipped 开关、用量、项目不可用；rejected 草稿、找不到、不可派发；
 * missed 应用没开或睡眠时错过的到点；interrupted 起过但进程中途没了（不重起）；resolved 用户处理掉了。
 */
export const DISPATCH_EVENT_KINDS = [
	"received",
	"queued",
	"awaiting-confirmation",
	"started",
	"completed",
	"failed",
	"skipped",
	"rejected",
	"missed",
	"interrupted",
	"resolved",
] as const;
export const DispatchEventKindSchema = Type.Union([
	Type.Literal("received"),
	Type.Literal("queued"),
	Type.Literal("awaiting-confirmation"),
	Type.Literal("started"),
	Type.Literal("completed"),
	Type.Literal("failed"),
	Type.Literal("skipped"),
	Type.Literal("rejected"),
	Type.Literal("missed"),
	Type.Literal("interrupted"),
	Type.Literal("resolved"),
]);
export type DispatchEventKind = (typeof DISPATCH_EVENT_KINDS)[number];

/** 回报的三态（与交接记录同名：通过 / 有疑点 / 卡住了）。 */
const VerdictSchema = Type.Union([Type.Literal("pass"), Type.Literal("issue"), Type.Literal("blocked")]);

/** 决策模型的分数与当时的阈值：例行任务筛选（T672）在「起」与「被筛掉」两行填，其余为 null。 */
export const DispatchDecisionSchema = Type.Object(
	{ score: Type.Union([Type.Number(), Type.Null()]), threshold: Type.Union([Type.Number(), Type.Null()]) },
	{ additionalProperties: false },
);

const text = (max: number) => Type.String({ maxLength: max });

/** 一行留痕。字段足够让界面直接写成一句话。 */
export const DispatchEventSchema = Type.Object(
	{
		seq: Type.Integer({ minimum: 1 }),
		at: Type.Number(),
		kind: DispatchEventKindSchema,
		taskId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		botId: Type.String({ minLength: 1 }),
		botName: text(200),
		source: DispatchSourceSchema,
		/** 触发编号：频道为「主题#序号」，定时为「例行任务编号@应触发时刻」。 */
		triggerId: Type.String({ minLength: 1, maxLength: 400 }),
		/** 做什么（消息正文或例行任务的「做什么」，截断）。 */
		goal: text(400),
		routineName: Type.Optional(text(80)),
		topic: Type.Optional(text(128)),
		/** 为什么（跳过、排队、被拒、错过、失败的原因码加一句英文）。 */
		reason: Type.Optional(text(500)),
		missedCount: Type.Optional(Type.Integer({ minimum: 1 })),
		/** 结果：交接回报的三态与摘要（完成时）。 */
		verdict: Type.Optional(VerdictSchema),
		summary: Type.Optional(text(500)),
		handoffId: Type.Optional(Type.String({ minLength: 1 })),
		project: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		decision: DispatchDecisionSchema,
	},
	{ additionalProperties: false },
);
export type DispatchEvent = Static<typeof DispatchEventSchema>;

/** 留痕上限：超过时只淘汰最老的事件（唯一会删事件的路径）。 */
export const DISPATCH_EVENTS_MAX = 2000;

const page = {
	offset: Type.Optional(Type.Integer({ minimum: 0 })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
};
export const DispatchEventQuerySchema = Type.Object(
	{ botId: Type.Optional(Type.String({ minLength: 1 })), ...page },
	{ additionalProperties: false },
);
export type DispatchEventQuery = Static<typeof DispatchEventQuerySchema>;

export const DispatchEventPageSchema = Type.Object(
	{
		events: Type.Array(DispatchEventSchema),
		total: Type.Integer({ minimum: 0 }),
		offset: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type DispatchEventPage = Static<typeof DispatchEventPageSchema>;

/** 追赶摘要的一条。 */
export const CatchUpItemSchema = Type.Object(
	{
		/** awaiting-confirmation / blocked / issue / candidates（等你定）；completed / skipped / missed / rejected / failed / interrupted（发生过）。 */
		kind: Type.Union([
			Type.Literal("awaiting-confirmation"),
			Type.Literal("blocked"),
			Type.Literal("issue"),
			Type.Literal("candidates"),
			Type.Literal("completed"),
			Type.Literal("skipped"),
			Type.Literal("missed"),
			Type.Literal("rejected"),
			Type.Literal("failed"),
			Type.Literal("interrupted"),
		]),
		at: Type.Number(),
		taskId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		botId: Type.String({ minLength: 1 }),
		botName: text(200),
		source: DispatchSourceSchema,
		goal: text(400),
		routineName: Type.Optional(text(80)),
		topic: Type.Optional(text(128)),
		reason: Type.Optional(text(500)),
		missedCount: Type.Optional(Type.Integer({ minimum: 1 })),
		verdict: Type.Optional(VerdictSchema),
		summary: Type.Optional(text(500)),
		/** 卡住了时 bot 提的问题（等你定）。 */
		questions: Type.Optional(Type.Array(text(500), { maxItems: 10 })),
		/** 回报里等用户决定写不写的候选条数（T676）。 */
		candidates: Type.Optional(Type.Integer({ minimum: 1 })),
		handoffId: Type.Optional(Type.String({ minLength: 1 })),
		project: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
	},
	{ additionalProperties: false },
);
export type CatchUpItem = Static<typeof CatchUpItemSchema>;

/** 等你定的（不因「看过了」消失，处理掉才消失）在前；发生过的（上次看过之后）在后，都是新到旧。 */
export const CatchUpSchema = Type.Object(
	{
		since: Type.Number(),
		waiting: Type.Array(CatchUpItemSchema),
		happened: Type.Array(CatchUpItemSchema),
	},
	{ additionalProperties: false },
);
export type CatchUp = Static<typeof CatchUpSchema>;

/** 日程页的一格：某个 bot 的某条例行任务在某个时刻应触发。 */
export const UpcomingRunSchema = Type.Object(
	{
		botId: Type.String({ minLength: 1 }),
		botName: text(200),
		routineId: Type.String({ minLength: 1 }),
		routineName: text(80),
		at: Type.Number(),
	},
	{ additionalProperties: false },
);
export type UpcomingRun = Static<typeof UpcomingRunSchema>;

export const UpcomingQuerySchema = Type.Object(
	{
		from: Type.Number(),
		to: Type.Number(),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
	},
	{ additionalProperties: false },
);
export type UpcomingQuery = Static<typeof UpcomingQuerySchema>;

export const DispatchChangedSchema = Type.Object(
	{ event: DispatchEventSchema },
	{ additionalProperties: false },
);
export type DispatchChanged = Static<typeof DispatchChangedSchema>;

const TASK_ID = Type.String({ minLength: 1, maxLength: 80, pattern: "^[A-Za-z0-9_-]+$" });

/** 用户发给某个 bot 的频道消息：正文上限与分派器收进任务书的上限相同（去掉控制符之后计）。 */
export const CHANNEL_MESSAGE_MAX = 4000;
/** 用户从界面发的消息写进全局频道的这个主题。 */
export const USER_CHANNEL_TOPIC = "inbox";
export const ChannelMessageInputSchema = Type.Object(
	{
		botId: Type.String({ minLength: 1, maxLength: 80, pattern: "^[A-Za-z0-9_-]+$" }),
		text: Type.String({ minLength: 1, maxLength: CHANNEL_MESSAGE_MAX * 2 }),
	},
	{ additionalProperties: false },
);
export type ChannelMessageInput = Static<typeof ChannelMessageInputSchema>;

/** 日程页「立即试跑」指向的例行任务：哪个 bot 的定义里第几条（宿主据此算例行任务编号）。 */
export const RoutineTargetSchema = Type.Object(
	{
		botId: Type.String({ minLength: 1, maxLength: 80, pattern: "^[A-Za-z0-9_-]+$" }),
		index: Type.Integer({ minimum: 0, maximum: 49 }),
	},
	{ additionalProperties: false },
);
export type RoutineTarget = Static<typeof RoutineTargetSchema>;

export const DispatchContract = defineDomain("dispatch", {
	methods: {
		/** 留痕分页（新到旧），可按 bot 过滤。 */
		listDispatchEvents: { args: Type.Tuple([DispatchEventQuerySchema]), result: DispatchEventPageSchema },
		/** 追赶摘要：发生过的从宿主记的「上次看过」起算。 */
		getCatchUp: { args: Type.Tuple([]), result: CatchUpSchema },
		/** 用户看过了（只认主窗口主框架）：只推进「发生过的」起点，不清等你定的事。 */
		markCatchUpSeen: { args: Type.Tuple([]), result: CatchUpSchema },
		/** 用户处理掉一件等你定的回报（只认主窗口主框架）；等确认的任务要经确认 bot 才会起。 */
		resolveDispatchTask: { args: Type.Tuple([TASK_ID]), result: CatchUpSchema },
		/** 日程：时间窗里各 bot 的例行任务应触发时刻（croner 计算）。 */
		listUpcomingRuns: { args: Type.Tuple([UpcomingQuerySchema]), result: Type.Array(UpcomingRunSchema) },
		/**
		 * 用户给某个 bot 发一条频道消息（只认主窗口主框架）：宿主签名后写进全局频道，唤醒走分派器的正常规则
		 * （未确认的非自带 bot 进「等你确认」）。模型工具与插件没有通往这里的路径。
		 */
		postChannelMessage: { args: Type.Tuple([ChannelMessageInputSchema]), result: Type.Null() },
		/**
		 * 日程页「立即试跑」（只认主窗口主框架）：把某个 bot 定义里的第几条例行任务现在就放进分派队列，
		 * 确认、项目信任、后台开关与运行记录都照到点的规矩走。
		 */
		runRoutineNow: { args: Type.Tuple([RoutineTargetSchema]), result: Type.Null() },
	},
	events: { dispatchChanged: DispatchChangedSchema },
});

export type DispatchApi = ClientOf<typeof DispatchContract>;
