import { type Static, Type } from "typebox";

/** 宿主分派器（T663）：宿主替 bot 起一次后台工作。触发来源是枚举；以后加来源只加枚举值。 */
export const DISPATCH_SOURCES = ["channel", "schedule"] as const;
export const DispatchSourceSchema = Type.Union([Type.Literal("channel"), Type.Literal("schedule")]);
export type DispatchSource = (typeof DISPATCH_SOURCES)[number];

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

const VerdictSchema = Type.Union([Type.Literal("pass"), Type.Literal("issue"), Type.Literal("blocked")]);

export const DispatchDecisionSchema = Type.Object(
	{ score: Type.Union([Type.Number(), Type.Null()]), threshold: Type.Union([Type.Number(), Type.Null()]) },
	{ additionalProperties: false },
);

export const RoutineScreeningInfoSchema = Type.Object(
	{
		source: Type.Union([Type.Literal("model"), Type.Literal("fallback")]),
		engine: Type.Optional(Type.Union([Type.Literal("laya-local"), Type.Literal("hosted-jev")])),
		score: Type.Optional(Type.Number()),
		threshold: Type.Optional(Type.Number()),
		confidence: Type.Optional(Type.Number()),
		skipped: Type.Optional(Type.Boolean()),
		fallbackReason: Type.Optional(Type.String({ maxLength: 120 })),
	},
	{ additionalProperties: false },
);
export type RoutineScreeningInfo = Static<typeof RoutineScreeningInfoSchema>;

const text = (max: number) => Type.String({ maxLength: max });

export const DispatchEventSchema = Type.Object(
	{
		seq: Type.Integer({ minimum: 1 }),
		at: Type.Number(),
		kind: DispatchEventKindSchema,
		taskId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		botId: Type.String({ minLength: 1 }),
		botName: text(200),
		source: DispatchSourceSchema,
		triggerId: Type.String({ minLength: 1, maxLength: 400 }),
		goal: text(400),
		routineName: Type.Optional(text(80)),
		topic: Type.Optional(text(128)),
		reason: Type.Optional(text(500)),
		missedCount: Type.Optional(Type.Integer({ minimum: 1 })),
		verdict: Type.Optional(VerdictSchema),
		summary: Type.Optional(text(500)),
		handoffId: Type.Optional(Type.String({ minLength: 1 })),
		project: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		decision: DispatchDecisionSchema,
		screening: Type.Optional(RoutineScreeningInfoSchema),
	},
	{ additionalProperties: false },
);
export type DispatchEvent = Static<typeof DispatchEventSchema>;

/** 留痕上限：超过时只淘汰最老的事件（唯一会删事件的路径）。 */
export const DISPATCH_EVENTS_MAX = 2000;

export interface DispatchEventQuery {
	botId?: string;
	offset?: number;
	limit?: number;
}

export interface DispatchEventPage {
	events: DispatchEvent[];
	total: number;
	offset: number;
}

export interface CatchUpItem {
	kind:
		| "awaiting-confirmation"
		| "blocked"
		| "issue"
		| "candidates"
		| "completed"
		| "skipped"
		| "missed"
		| "rejected"
		| "failed"
		| "interrupted";
	at: number;
	taskId: string | null;
	botId: string;
	botName: string;
	source: DispatchSource;
	goal: string;
	routineName?: string;
	topic?: string;
	reason?: string;
	missedCount?: number;
	verdict?: "pass" | "issue" | "blocked";
	summary?: string;
	questions?: string[];
	candidates?: number;
	handoffId?: string;
	project: string | null;
}

export interface CatchUp {
	since: number;
	waiting: CatchUpItem[];
	happened: CatchUpItem[];
}

export interface UpcomingRun {
	botId: string;
	botName: string;
	routineId: string;
	routineName: string;
	at: number;
}

export interface UpcomingQuery {
	from: number;
	to: number;
	limit?: number;
}

export interface DispatchChanged {
	event: DispatchEvent;
}

export const CHANNEL_MESSAGE_MAX = 4000;
/** 用户从界面发的消息写进全局频道的这个主题。 */
export const USER_CHANNEL_TOPIC = "inbox";

export interface ChannelMessageInput {
	botId: string;
	text: string;
}

export interface RoutineTarget {
	botId: string;
	index: number;
}
