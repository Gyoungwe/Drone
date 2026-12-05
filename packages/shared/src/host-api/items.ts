import { type Static, Type } from "typebox";
import { defineDomain } from "./define";

/**
 * Research Items & Waits Host API (B3).
 * Schema owned by `@gyoungwe/pi-bots/store`; Drone exposes read views and a main-frame-only answer action.
 */
export const ItemStatusSchema = Type.Union([
	Type.Literal("in_progress"),
	Type.Literal("waiting"),
	Type.Literal("needs_you"),
	Type.Literal("done"),
	Type.Literal("cancelled"),
]);
export type ItemStatus = Static<typeof ItemStatusSchema>;

export const ItemAskSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		question: Type.String(),
		options: Type.Optional(Type.Array(Type.String())),
		recommended: Type.Optional(Type.Integer({ minimum: 0 })),
		answer: Type.Optional(Type.String()),
		answeredAt: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
export type ItemAsk = Static<typeof ItemAskSchema>;

export const ItemCommentSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		author: Type.String(),
		text: Type.String(),
		createdAt: Type.String(),
	},
	{ additionalProperties: false },
);
export type ItemComment = Static<typeof ItemCommentSchema>;

export const ItemRecordSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		projectId: Type.String(),
		title: Type.String(),
		doneMeans: Type.String(),
		description: Type.Optional(Type.String()),
		status: ItemStatusSchema,
		waitingOn: Type.Optional(Type.String()),
		asks: Type.Array(ItemAskSchema),
		comments: Type.Array(ItemCommentSchema),
		linkedSessions: Type.Array(Type.String()),
		linkedRuns: Type.Array(Type.String()),
		linkedHandoffs: Type.Array(Type.String()),
		linkedArtifacts: Type.Array(Type.String()),
		version: Type.Integer({ minimum: 0 }),
		createdAt: Type.String(),
		updatedAt: Type.String(),
	},
	{ additionalProperties: false },
);
export type ItemRecord = Static<typeof ItemRecordSchema>;

export const ItemFilterSchema = Type.Object(
	{
		projectId: Type.Optional(Type.String({ minLength: 1 })),
		status: Type.Optional(Type.Union([ItemStatusSchema, Type.Array(ItemStatusSchema)])),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
	},
	{ additionalProperties: false },
);
export type ItemFilter = Static<typeof ItemFilterSchema>;

export const WaitEventTopicSchema = Type.Union([
	Type.Literal("compute.job_finished"),
	Type.Literal("handoff.completed"),
	Type.Literal("zotero.item_added"),
	Type.Literal("knowledge.changed"),
]);
export type WaitEventTopic = Static<typeof WaitEventTopicSchema>;

export const WaitStatusSchema = Type.Union([
	Type.Literal("armed"),
	Type.Literal("fired"),
	Type.Literal("expired"),
	Type.Literal("cancelled"),
]);
export type WaitStatus = Static<typeof WaitStatusSchema>;

export const WaitRecordSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		itemId: Type.Optional(Type.String()),
		botId: Type.String({ minLength: 1 }),
		projectId: Type.Optional(Type.String()),
		projectDir: Type.Optional(Type.String()),
		eventTopic: Type.Optional(WaitEventTopicSchema),
		matchFilter: Type.Optional(Type.Record(Type.String(), Type.String())),
		deadlineAt: Type.Optional(Type.String()),
		prompt: Type.String(),
		once: Type.Literal(true),
		status: WaitStatusSchema,
		createdAt: Type.String(),
		firedAt: Type.Optional(Type.String()),
		firedReason: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
export type WaitRecord = Static<typeof WaitRecordSchema>;

export const WaitFilterSchema = Type.Object(
	{
		botId: Type.Optional(Type.String({ minLength: 1 })),
		projectId: Type.Optional(Type.String({ minLength: 1 })),
		projectDir: Type.Optional(Type.String({ minLength: 1 })),
		itemId: Type.Optional(Type.String({ minLength: 1 })),
		status: Type.Optional(WaitStatusSchema),
		eventTopic: Type.Optional(WaitEventTopicSchema),
	},
	{ additionalProperties: false },
);
export type WaitFilter = Static<typeof WaitFilterSchema>;

export const WaitUpdateInputSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" }),
		deadlineAt: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
		prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 20000 })),
	},
	{ additionalProperties: false },
);
export type WaitUpdateInput = Static<typeof WaitUpdateInputSchema>;

export const ItemsChangedEventSchema = Type.Object(
	{
		reason: Type.String(),
		itemId: Type.Optional(Type.String()),
		waitId: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
export type ItemsChangedEvent = Static<typeof ItemsChangedEventSchema>;

export const ItemsContract = defineDomain("items", {
	methods: {
		listItems: {
			args: Type.Tuple([Type.Optional(ItemFilterSchema)]),
			result: Type.Array(ItemRecordSchema),
			access: "desktop",
		},
		getItem: {
			args: Type.Tuple([Type.String({ minLength: 1 })]),
			result: Type.Union([ItemRecordSchema, Type.Null()]),
			access: "desktop",
		},
		answerItem: {
			args: Type.Tuple([Type.String({ minLength: 1 }), Type.String({ minLength: 1, maxLength: 4000 })]),
			result: Type.Union([ItemRecordSchema, Type.Null()]),
			access: "desktop",
		},
		closeItem: {
			args: Type.Tuple([
				Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" }),
			]),
			result: Type.Union([ItemRecordSchema, Type.Null()]),
			access: "desktop",
		},
		listWaits: {
			args: Type.Tuple([Type.Optional(WaitFilterSchema)]),
			result: Type.Array(WaitRecordSchema),
			access: "desktop",
		},
		cancelWait: {
			args: Type.Tuple([
				Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" }),
			]),
			result: Type.Union([WaitRecordSchema, Type.Null()]),
			access: "desktop",
		},
		triggerWaitNow: {
			args: Type.Tuple([
				Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" }),
			]),
			result: Type.Union([WaitRecordSchema, Type.Null()]),
			access: "desktop",
		},
		updateWait: {
			args: Type.Tuple([WaitUpdateInputSchema]),
			result: Type.Union([WaitRecordSchema, Type.Null()]),
			access: "desktop",
		},
	},
	events: {
		changed: { payload: ItemsChangedEventSchema },
	},
});

/** Main-frame-only mutations for items. */
export const ITEMS_USER_MUTATIONS = [
	"answerItem",
	"closeItem",
	"cancelWait",
	"triggerWaitNow",
	"updateWait",
] as const;

export interface ItemsApi {
	listItems(filter?: ItemFilter): Promise<ItemRecord[]>;
	getItem(itemId: string): Promise<ItemRecord | null>;
	answerItem(itemId: string, choiceOrText: string): Promise<ItemRecord | null>;
	closeItem(itemId: string): Promise<ItemRecord | null>;
	listWaits(filter?: WaitFilter): Promise<WaitRecord[]>;
	cancelWait(waitId: string): Promise<WaitRecord | null>;
	triggerWaitNow(waitId: string): Promise<WaitRecord | null>;
	updateWait(input: WaitUpdateInput): Promise<WaitRecord | null>;
	onItemsChanged(cb: (event: ItemsChangedEvent) => void): () => void;
}
