import {
	type ImageInput,
	MAX_PENDING_QUEUE_SIZE,
	type PendingQueueItem,
	type PendingQueueItemKind,
	type QueueActionInput,
	type QueueActionResult,
	type QueueUpdateEvent,
} from "@drone/shared";
import { inboxFor } from "./durable-inbox";

export const QUEUE_FULL_MESSAGE = "待发送队列已满（最多 3 条），请等待发送或取回/删除后再试";

const LOCAL_SLASH_COMMANDS = new Set(["compact", "name", "export", "settings", "mcp"]);

export interface SdkImagePayload {
	type: "image";
	data: string;
	mimeType: string;
}

export interface QueueableSession {
	readonly sessionId: string;
	readonly sessionFile?: string;
	getSteeringMessages(): readonly string[];
	getFollowUpMessages(): readonly string[];
}

export interface PendingQueueDeps<S extends QueueableSession = QueueableSession> {
	clearQueue(session: S): { steering: string[]; followUp: string[] };
	steer(session: S, text: string, images?: SdkImagePayload[]): Promise<unknown>;
	followUp(session: S, text: string, images?: SdkImagePayload[]): Promise<unknown>;
	emitEvent(sessionId: string, event: QueueUpdateEvent): void;
	syncInbox?: (sessionFile: string, snapshot: readonly string[]) => void;
	now?: () => number;
}

interface InternalItem {
	id: string;
	kind: PendingQueueItemKind;
	pendingOrder: number;
	text: string;
	images?: ImageInput[];
	attachmentCount?: number;
	createdAt: number;
}

interface SessionQueueState {
	nextOrder: number;
	items: InternalItem[];
	rebuilding: boolean;
	actionChain: Promise<void>;
}

export function isLocalSlashCommand(text: string, hasExtCmd: (name: string) => boolean): boolean {
	if (!text.startsWith("/")) return false;
	const match = /^\/([^\s]+)/.exec(text);
	const name = match?.[1] ?? "";
	return !!name && (LOCAL_SLASH_COMMANDS.has(name) || hasExtCmd(name));
}

const toSdkImages = (images?: ImageInput[]): SdkImagePayload[] | undefined =>
	images?.length ? images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })) : undefined;

const sortByOrder = (items: readonly InternalItem[]): InternalItem[] =>
	[...items].sort((a, b) => a.pendingOrder - b.pendingOrder);

function projectItem(item: InternalItem): PendingQueueItem {
	return {
		id: item.id,
		kind: item.kind,
		pendingOrder: item.pendingOrder,
		text: item.text,
		...(item.attachmentCount && item.attachmentCount > 0 ? { attachmentCount: item.attachmentCount } : {}),
		createdAt: item.createdAt,
	};
}

function findLastIndexByText(items: readonly InternalItem[], text: string): number {
	for (let i = items.length - 1; i >= 0; i -= 1) {
		if (items[i]?.text === text) return i;
	}
	return -1;
}

/**
 * Per-session pending queue coordinator (max 3 model-bound messages) with
 * takeBack / delete / steer / unsteer synchronized with Pi SDK & DurableInbox.
 */
export class PendingQueueCoordinator<S extends QueueableSession = QueueableSession> {
	private readonly sessions = new Map<string, SessionQueueState>();
	private seq = 0;
	private readonly now: () => number;
	private readonly syncInbox: (sessionFile: string, snapshot: readonly string[]) => void;

	constructor(private readonly deps: PendingQueueDeps<S>) {
		this.now = deps.now ?? Date.now;
		this.syncInbox =
			deps.syncInbox ??
			((sessionFile, snapshot) => {
				try {
					inboxFor(sessionFile).sync(snapshot);
				} catch {
					// Inbox persistence failure must not break live queue updates
				}
			});
	}

	private getOrCreate(sessionId: string): SessionQueueState {
		let state = this.sessions.get(sessionId);
		if (!state) {
			state = { nextOrder: 0, items: [], rebuilding: false, actionChain: Promise.resolve() };
			this.sessions.set(sessionId, state);
		}
		return state;
	}

	private nextId(): string {
		this.seq += 1;
		return `pq-${this.seq}`;
	}

	private project(state: SessionQueueState): PendingQueueItem[] {
		const steer = sortByOrder(state.items.filter((i) => i.kind === "steer"));
		const followUp = sortByOrder(state.items.filter((i) => i.kind === "followUp"));
		return [...steer, ...followUp].map(projectItem);
	}

	count(sessionId: string): number {
		return this.sessions.get(sessionId)?.items.length ?? 0;
	}

	isFull(sessionId: string): boolean {
		return this.count(sessionId) >= MAX_PENDING_QUEUE_SIZE;
	}

	list(sessionId: string, session?: S): PendingQueueItem[] {
		const state = this.getOrCreate(sessionId);
		if (session && !state.rebuilding && state.items.length === 0) {
			const steering = session.getSteeringMessages();
			const followUp = session.getFollowUpMessages();
			if (steering.length > 0 || followUp.length > 0) this.reconcile(state, steering, followUp);
		}
		return this.project(state);
	}

	enqueue(
		sessionId: string,
		input: { text: string; images?: ImageInput[]; attachmentCount?: number },
	): PendingQueueItem {
		const state = this.getOrCreate(sessionId);
		if (state.items.length >= MAX_PENDING_QUEUE_SIZE) throw new Error(QUEUE_FULL_MESSAGE);
		const count = input.images?.length ? input.images.length : input.attachmentCount;
		const item: InternalItem = {
			id: this.nextId(),
			kind: "followUp",
			pendingOrder: state.nextOrder++,
			text: input.text,
			...(input.images?.length ? { images: [...input.images] } : {}),
			...(count && count > 0 ? { attachmentCount: count } : {}),
			createdAt: this.now(),
		};
		state.items.push(item);
		return projectItem(item);
	}

	rollback(sessionId: string, itemId: string): void {
		const state = this.sessions.get(sessionId);
		if (state) state.items = state.items.filter((i) => i.id !== itemId);
	}

	/** Reconciles an SDK queue_update event; returns null during rebuild to avoid flicker. */
	observeSdkQueueUpdate(
		sessionId: string,
		event: { type: "queue_update"; steering: readonly string[]; followUp: readonly string[] },
	): QueueUpdateEvent | null {
		const state = this.getOrCreate(sessionId);
		if (state.rebuilding) return null;
		this.reconcile(state, event.steering, event.followUp);
		return {
			type: "queue_update",
			steering: [...event.steering],
			followUp: [...event.followUp],
			pendingMessages: this.project(state),
		};
	}

	/** Reconciles empty queue on agent_settled so delivered steer/followUp items never linger. */
	reconcileSettled(session: S): void {
		if (this.count(session.sessionId) === 0) return;
		const steering = session.getSteeringMessages();
		const followUp = session.getFollowUpMessages();
		if (steering.length > 0 || followUp.length > 0) return;
		const ev = this.observeSdkQueueUpdate(session.sessionId, { type: "queue_update", steering, followUp });
		if (ev) this.deps.emitEvent(session.sessionId, ev);
	}

	applyAction(session: S, input: QueueActionInput): Promise<QueueActionResult> {
		const state = this.getOrCreate(session.sessionId);
		const run = state.actionChain.then(() => this.runAction(session, state, input));
		state.actionChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private async runAction(
		session: S,
		state: SessionQueueState,
		input: QueueActionInput,
	): Promise<QueueActionResult> {
		const prevSig = state.items.map((i) => `${i.id}:${i.kind}`).join("|");
		this.reconcile(state, session.getSteeringMessages(), session.getFollowUpMessages());
		const target = state.items.find((i) => i.id === input.itemId);
		if (!target) {
			const pending = this.project(state);
			if (state.items.map((i) => `${i.id}:${i.kind}`).join("|") !== prevSig) {
				this.emitSnapshot(session, state, pending);
			}
			return { ok: false, reason: "Queued item not found", pending };
		}
		let takenBackText: string | undefined;
		let planned: InternalItem[];
		if (input.action === "takeBack") {
			takenBackText = target.text;
			planned = state.items.filter((i) => i.id !== input.itemId);
		} else if (input.action === "delete") {
			planned = state.items.filter((i) => i.id !== input.itemId);
		} else if (input.action === "steer") {
			if (target.kind === "steer") return { ok: true, pending: this.project(state) };
			planned = state.items.map((i) => (i.id === input.itemId ? { ...i, kind: "steer" as const } : i));
		} else {
			if (target.kind === "followUp") return { ok: true, pending: this.project(state) };
			planned = state.items.map((i) => (i.id === input.itemId ? { ...i, kind: "followUp" as const } : i));
		}
		const rebuilt = await this.rebuildAndBroadcast(session, state, planned);
		if (!rebuilt.ok) return { ok: false, reason: rebuilt.reason, pending: rebuilt.pending };
		return { ok: true, ...(takenBackText !== undefined ? { takenBackText } : {}), pending: rebuilt.pending };
	}

	/** Clears both steer and followUp queues, returning texts in order (steer first, then followUp). */
	clear(session: S): { steering: string[]; followUp: string[] } {
		const state = this.getOrCreate(session.sessionId);
		const prevSteer = sortByOrder(state.items.filter((i) => i.kind === "steer")).map((i) => i.text);
		const prevFollowUp = sortByOrder(state.items.filter((i) => i.kind === "followUp")).map((i) => i.text);
		state.rebuilding = true;
		let sdkCleared: { steering: string[]; followUp: string[] };
		try {
			sdkCleared = this.deps.clearQueue(session);
			state.items = [];
		} finally {
			state.rebuilding = false;
		}
		if (session.sessionFile) this.syncInbox(session.sessionFile, []);
		const steering = prevSteer.length > 0 ? prevSteer : [...sdkCleared.steering];
		const followUp = prevFollowUp.length > 0 ? prevFollowUp : [...sdkCleared.followUp];
		this.deps.emitEvent(session.sessionId, {
			type: "queue_update",
			steering: [],
			followUp: [],
			pendingMessages: [],
		});
		return { steering, followUp };
	}

	forget(sessionId: string): void {
		this.sessions.delete(sessionId);
	}

	private emitSnapshot(session: S, state: SessionQueueState, pending: PendingQueueItem[]): void {
		const steerTexts = sortByOrder(state.items.filter((i) => i.kind === "steer")).map((i) => i.text);
		const followUpTexts = sortByOrder(state.items.filter((i) => i.kind === "followUp")).map((i) => i.text);
		if (session.sessionFile) this.syncInbox(session.sessionFile, [...steerTexts, ...followUpTexts]);
		this.deps.emitEvent(session.sessionId, {
			type: "queue_update",
			steering: steerTexts,
			followUp: followUpTexts,
			pendingMessages: pending,
		});
	}

	private async rebuildAndBroadcast(
		session: S,
		state: SessionQueueState,
		planned: readonly InternalItem[],
	): Promise<
		{ ok: true; pending: PendingQueueItem[] } | { ok: false; reason: string; pending: PendingQueueItem[] }
	> {
		const steerItems = sortByOrder(planned.filter((i) => i.kind === "steer"));
		const followUpItems = sortByOrder(planned.filter((i) => i.kind === "followUp"));
		const beforeIds = new Set(state.items.map((i) => i.id));
		let errorReason: string | null = null;
		state.rebuilding = true;
		try {
			this.deps.clearQueue(session);
			for (const item of steerItems) await this.deps.steer(session, item.text, toSdkImages(item.images));
			for (const item of followUpItems)
				await this.deps.followUp(session, item.text, toSdkImages(item.images));
		} catch (error) {
			errorReason = error instanceof Error ? error.message : String(error);
		} finally {
			state.rebuilding = false;
		}
		const addedDuringRebuild = state.items.filter((i) => !beforeIds.has(i.id));
		state.items = [...steerItems, ...followUpItems, ...addedDuringRebuild];
		this.reconcile(state, session.getSteeringMessages(), session.getFollowUpMessages());
		const pending = this.project(state);
		this.emitSnapshot(session, state, pending);
		return errorReason ? { ok: false, reason: errorReason, pending } : { ok: true, pending };
	}

	private reconcile(
		state: SessionQueueState,
		steering: readonly string[],
		followUp: readonly string[],
	): void {
		state.items = [
			...this.reconcileKind(state, "steer", steering),
			...this.reconcileKind(state, "followUp", followUp),
		];
	}

	private reconcileKind(
		state: SessionQueueState,
		kind: PendingQueueItemKind,
		incoming: readonly string[],
	): InternalItem[] {
		const pool = sortByOrder(state.items.filter((i) => i.kind === kind));
		const matched = new Array<InternalItem | null>(incoming.length).fill(null);
		for (let i = incoming.length - 1; i >= 0; i -= 1) {
			const text = incoming[i];
			if (text === undefined) continue;
			const idx = findLastIndexByText(pool, text);
			const found = idx >= 0 ? pool[idx] : undefined;
			if (found) {
				matched[i] = found;
				pool.splice(idx, 1);
			}
		}
		return incoming.map((text, i) => {
			const existing = matched[i];
			if (existing) return existing;
			return { id: this.nextId(), kind, pendingOrder: state.nextOrder++, text, createdAt: this.now() };
		});
	}
}
