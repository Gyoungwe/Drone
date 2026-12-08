import { Type } from "typebox";

/** Maximum number of model-bound messages allowed in the pending queue while streaming. */
export const MAX_PENDING_QUEUE_SIZE = 3;

export type PendingQueueItemKind = "followUp" | "steer";
export type QueueActionKind = "takeBack" | "delete" | "steer" | "unsteer";

/**
 * Structured projection of a pending queued message.
 * Only carries attachment summary counts — never raw image base64 or local binary payloads.
 */
export interface PendingQueueItem {
	id: string;
	kind: PendingQueueItemKind;
	/** Monotonic enqueue sequence used to restore original position on unsteer. */
	pendingOrder: number;
	text: string;
	attachmentCount?: number;
	createdAt: number;
}

export interface QueueActionInput {
	sessionId: string;
	itemId: string;
	action: QueueActionKind;
}

export interface QueueActionResult {
	ok: boolean;
	reason?: string;
	takenBackText?: string;
	pending: PendingQueueItem[];
}

const Id = Type.String({ minLength: 1 });

export const PendingQueueItemKindSchema = Type.Union([Type.Literal("followUp"), Type.Literal("steer")]);

export const PendingQueueItemSchema = Type.Object(
	{
		id: Id,
		kind: PendingQueueItemKindSchema,
		pendingOrder: Type.Integer({ minimum: 0 }),
		text: Type.String(),
		attachmentCount: Type.Optional(Type.Integer({ minimum: 0 })),
		createdAt: Type.Number(),
	},
	{ additionalProperties: false },
);

export const QueueActionKindSchema = Type.Union([
	Type.Literal("takeBack"),
	Type.Literal("delete"),
	Type.Literal("steer"),
	Type.Literal("unsteer"),
]);

export const QueueActionInputSchema = Type.Object(
	{
		sessionId: Id,
		itemId: Id,
		action: QueueActionKindSchema,
	},
	{ additionalProperties: false },
);

export const QueueActionResultSchema = Type.Object(
	{
		ok: Type.Boolean(),
		reason: Type.Optional(Type.String()),
		takenBackText: Type.Optional(Type.String()),
		pending: Type.Array(PendingQueueItemSchema),
	},
	{ additionalProperties: false },
);

/**
 * Fallback projection when a legacy queue_update arrives without structured pendingMessages.
 */
export function pendingItemsFromLegacyQueue(
	steering: readonly string[],
	followUp: readonly string[],
): PendingQueueItem[] {
	const items: PendingQueueItem[] = [];
	let order = 0;
	for (const text of steering) {
		items.push({
			id: `legacy-steer-${order}`,
			kind: "steer",
			pendingOrder: order,
			text,
			createdAt: 0,
		});
		order += 1;
	}
	for (const text of followUp) {
		items.push({
			id: `legacy-followUp-${order}`,
			kind: "followUp",
			pendingOrder: order,
			text,
			createdAt: 0,
		});
		order += 1;
	}
	return items;
}

/** Projects a queue_update event into both legacy followUpQueue and structured pendingMessages. */
export function projectQueueUpdate(event: {
	steering?: readonly string[];
	followUp?: readonly string[];
	pendingMessages?: readonly PendingQueueItem[];
}): { followUpQueue: string[]; pendingMessages: PendingQueueItem[] } {
	const followUp = event.followUp ?? [];
	return {
		followUpQueue: [...followUp],
		pendingMessages: Array.isArray(event.pendingMessages)
			? [...event.pendingMessages]
			: pendingItemsFromLegacyQueue(event.steering ?? [], followUp),
	};
}
