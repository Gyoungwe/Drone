import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type {
	ItemFilter,
	ItemRecord,
	ItemsChangedEvent,
	WaitFilter,
	WaitRecord,
	WaitUpdateInput,
} from "@drone/shared";
import { atomicWriteFile } from "../atomic-write";
import type { BotHostRuntime } from "../bots/host-runtime";

export interface ItemsServicePort {
	listItems(filter?: ItemFilter): Promise<ItemRecord[]>;
	getItem(itemId: string): Promise<ItemRecord | null>;
	answerItem(itemId: string, choiceOrText: string): Promise<ItemRecord | null>;
	closeItem(itemId: string): Promise<ItemRecord | null>;
	listWaits(filter?: WaitFilter): Promise<WaitRecord[]>;
	cancelWait(waitId: string): Promise<WaitRecord | null>;
	triggerWaitNow(waitId: string): Promise<WaitRecord | null>;
	updateWait(input: WaitUpdateInput): Promise<WaitRecord | null>;
	onChanged(listener: (event: ItemsChangedEvent) => void): () => void;
}

export interface ItemsServiceDeps {
	readonly bots: BotHostRuntime;
	/** Sends `/item answer <id> <choiceOrText>` into a live or newly created session for the item's project. */
	readonly sendAnswerCommand: (item: ItemRecord, command: string) => Promise<void>;
	/** Sends `/wait cancel <id>` into a live or newly created session to cancel an armed wait. */
	readonly sendWaitCommand?: (wait: WaitRecord, command: string) => Promise<void>;
	/** Immediately dispatches an armed wait using the same wake path as deadline expiry. */
	readonly triggerWaitNow?: (wait: WaitRecord) => Promise<void>;
	/** Notified after a wait is cancelled so WaitRelayService can refresh timers. */
	readonly onWaitCancelled?: (waitId: string) => void;
	/** Notified after a wait deadline or prompt is updated so WaitRelayService can refresh timers. */
	readonly onWaitUpdated?: (waitId: string) => void;
}

const ITEM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const WAIT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ISO_DEADLINE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const MAX_WAIT_HORIZON_MS = 5 * 365 * 24 * 60 * 60 * 1000;

interface ItemsIndexFile {
	v: 1;
	items: Record<string, ItemRecord>;
}

interface WaitsIndexFile {
	v: 1;
	waits: Record<string, WaitRecord>;
}

async function readItemsIndexFile(itemsFile: string): Promise<ItemsIndexFile> {
	if (!existsSync(itemsFile)) return { v: 1, items: {} };
	const parsed = JSON.parse(await readFile(itemsFile, "utf8")) as unknown;
	const entries = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
			? (parsed as { items: unknown[] }).items
			: null;
	if (entries) {
		const items: Record<string, ItemRecord> = {};
		for (const entry of entries as ItemRecord[]) {
			if (entry && typeof entry.id === "string") items[entry.id] = entry;
		}
		return { v: 1, items };
	}
	const obj = parsed as Partial<ItemsIndexFile>;
	if (obj?.v !== 1 || !obj.items || typeof obj.items !== "object") return { v: 1, items: {} };
	return { v: 1, items: { ...obj.items } };
}

async function readWaitsIndexFile(waitsFile: string): Promise<WaitsIndexFile> {
	if (!existsSync(waitsFile)) return { v: 1, waits: {} };
	const parsed = JSON.parse(await readFile(waitsFile, "utf8")) as Partial<WaitsIndexFile>;
	if (parsed?.v !== 1 || !parsed.waits || typeof parsed.waits !== "object") return { v: 1, waits: {} };
	return { v: 1, waits: { ...parsed.waits } };
}

async function writeJsonFileAtomic(filePath: string, data: unknown): Promise<void> {
	await atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`, {
		mode: 0o600,
		dirMode: 0o700,
	});
}

function validateItemId(itemId: string): string {
	const trimmed = itemId.trim();
	if (!trimmed) throw new Error("item-id-empty: itemId cannot be empty");
	if (!ITEM_ID_PATTERN.test(trimmed))
		throw new Error("item-id-invalid: itemId contains unsupported characters");
	return trimmed;
}

function validateWaitId(waitId: string): string {
	const trimmed = waitId.trim();
	if (!trimmed) throw new Error("wait-id-empty: waitId cannot be empty");
	if (!WAIT_ID_PATTERN.test(trimmed))
		throw new Error("wait-id-invalid: waitId contains unsupported characters");
	return trimmed;
}

function parseValidIsoDeadline(raw: string, now = Date.now()): string {
	const trimmed = raw.trim();
	if (!ISO_DEADLINE_PATTERN.test(trimmed)) throw new Error(`wait-deadline-invalid: ${raw}`);
	const ms = Date.parse(trimmed);
	if (!Number.isFinite(ms)) throw new Error(`wait-deadline-invalid: ${raw}`);
	if (ms <= now) throw new Error(`wait-deadline-past: ${raw}`);
	if (ms > now + MAX_WAIT_HORIZON_MS) throw new Error(`wait-deadline-too-far: ${raw}`);
	return new Date(ms).toISOString();
}

/**
 * B3 Research Items & Waits service: all reads go through `@gyoungwe/pi-bots/store`,
 * and answering a pending ask routes through `/item answer <id> <choiceOrText>`.
 */
export class ItemsService implements ItemsServicePort {
	private readonly listeners = new Set<(event: ItemsChangedEvent) => void>();
	private readonly triggeringWaits = new Set<string>();
	private waitsMutationQueue: Promise<void> = Promise.resolve();

	constructor(private readonly deps: ItemsServiceDeps) {}

	private runSerializedWaits<T>(work: () => Promise<T>): Promise<T> {
		const next = this.waitsMutationQueue.then(work, work);
		this.waitsMutationQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	async listItems(filter?: ItemFilter): Promise<ItemRecord[]> {
		const store = await this.deps.bots.store();
		return store.readItems(filter, this.deps.bots.agentDir()) as ItemRecord[];
	}

	async getItem(itemId: string): Promise<ItemRecord | null> {
		const store = await this.deps.bots.store();
		return (store.readItem(itemId, this.deps.bots.agentDir()) as ItemRecord | undefined) ?? null;
	}

	async answerItem(itemId: string, choiceOrText: string): Promise<ItemRecord | null> {
		const trimmed = choiceOrText.trim();
		if (!trimmed) throw new Error("item-answer-empty: answer cannot be empty");
		const store = await this.deps.bots.store();
		const agentDir = this.deps.bots.agentDir();
		const item = store.readItem(itemId, agentDir) as ItemRecord | undefined;
		if (!item) return null;
		await this.deps.sendAnswerCommand(item, `/item answer ${item.id} ${trimmed}`);
		const updated = (store.readItem(itemId, agentDir) as ItemRecord | undefined) ?? null;
		this.notify({ reason: "answered", itemId });
		return updated;
	}

	async closeItem(itemId: string): Promise<ItemRecord | null> {
		const trimmed = validateItemId(itemId);
		const result = await this.runSerializedWaits(async () => {
			const store = await this.deps.bots.store();
			const { itemsFile, waitsFile } = store.getPiBotsPaths(this.deps.bots.agentDir());
			const itemsIndex = await readItemsIndexFile(itemsFile);
			const current = Object.hasOwn(itemsIndex.items, trimmed) ? itemsIndex.items[trimmed] : undefined;
			if (!current) return { found: false as const, item: null, cancelledWaitIds: [] as string[] };
			if (current.status === "done" || current.status === "cancelled") {
				delete itemsIndex.items[trimmed];
				await writeJsonFileAtomic(itemsFile, itemsIndex);
				return { found: true as const, item: null, cancelledWaitIds: [] as string[] };
			}
			const { waitingOn: _drop, ...rest } = current;
			const closed: ItemRecord = {
				...rest,
				status: "cancelled",
				version: current.version + 1,
				updatedAt: new Date().toISOString(),
			};
			itemsIndex.items[trimmed] = closed;
			await writeJsonFileAtomic(itemsFile, itemsIndex);
			const cancelledWaitIds = await this.cancelArmedWaitsForItem(waitsFile, trimmed);
			return { found: true as const, item: closed, cancelledWaitIds };
		});
		if (!result.found) return null;
		for (const waitId of result.cancelledWaitIds) this.deps.onWaitCancelled?.(waitId);
		this.notify({ reason: "closed", itemId: trimmed });
		return result.item;
	}

	private async cancelArmedWaitsForItem(waitsFile: string, itemId: string): Promise<string[]> {
		const waitsIndex = await readWaitsIndexFile(waitsFile);
		const cancelledIds: string[] = [];
		for (const [wid, wait] of Object.entries(waitsIndex.waits)) {
			if (wait.itemId === itemId && wait.status === "armed") {
				waitsIndex.waits[wid] = { ...wait, status: "cancelled" };
				cancelledIds.push(wid);
			}
		}
		if (cancelledIds.length > 0) await writeJsonFileAtomic(waitsFile, waitsIndex);
		return cancelledIds;
	}

	async listWaits(filter?: WaitFilter): Promise<WaitRecord[]> {
		const store = await this.deps.bots.store();
		return store.readWaits(filter, this.deps.bots.agentDir()) as WaitRecord[];
	}

	async cancelWait(waitId: string): Promise<WaitRecord | null> {
		const trimmed = validateWaitId(waitId);
		const store = await this.deps.bots.store();
		const agentDir = this.deps.bots.agentDir();
		const wait = store.readWait(trimmed, agentDir) as WaitRecord | undefined;
		if (!wait) return null;
		if (!WAIT_ID_PATTERN.test(wait.id)) throw new Error("wait-id-invalid: stored wait id is invalid");
		if (!this.deps.sendWaitCommand) throw new Error("wait-cancel-unavailable: wait command bridge missing");
		await this.deps.sendWaitCommand(wait, `/wait cancel ${wait.id}`);
		const updated = (store.readWait(trimmed, agentDir) as WaitRecord | undefined) ?? null;
		this.deps.onWaitCancelled?.(trimmed);
		this.notify({ reason: "wait-changed", waitId: trimmed });
		return updated;
	}

	async triggerWaitNow(waitId: string): Promise<WaitRecord | null> {
		const trimmed = validateWaitId(waitId);
		if (!this.deps.triggerWaitNow) throw new Error("wait-trigger-unavailable: wait trigger bridge missing");
		if (this.triggeringWaits.has(trimmed)) {
			throw new Error(`wait-not-armed: ${trimmed} is already triggering`);
		}
		this.triggeringWaits.add(trimmed);
		try {
			const fired = await this.runSerializedWaits(async () => {
				const store = await this.deps.bots.store();
				const { waitsFile } = store.getPiBotsPaths(this.deps.bots.agentDir());
				const index = await readWaitsIndexFile(waitsFile);
				const current = Object.hasOwn(index.waits, trimmed) ? index.waits[trimmed] : undefined;
				if (!current) return null;
				if (current.status !== "armed") throw new Error(`wait-not-armed: ${trimmed} is ${current.status}`);
				const record: WaitRecord = {
					...current,
					status: "fired",
					firedAt: new Date().toISOString(),
					firedReason: "manual-trigger",
				};
				index.waits[trimmed] = record;
				await writeJsonFileAtomic(waitsFile, index);
				return record;
			});
			if (!fired) return null;
			await this.deps.triggerWaitNow(fired);
			this.notify({ reason: "wait-triggered", waitId: trimmed });
			return fired;
		} finally {
			this.triggeringWaits.delete(trimmed);
		}
	}

	async updateWait(input: WaitUpdateInput): Promise<WaitRecord | null> {
		const trimmed = validateWaitId(input.id);
		const nextDeadline = input.deadlineAt !== undefined ? parseValidIsoDeadline(input.deadlineAt) : undefined;
		const nextPrompt = input.prompt !== undefined ? input.prompt.trim() : undefined;
		if (nextPrompt !== undefined && !nextPrompt) throw new Error("wait-prompt-empty: prompt cannot be empty");
		if (nextDeadline === undefined && nextPrompt === undefined) {
			throw new Error("wait-update-empty: deadlineAt or prompt is required");
		}
		const updated = await this.runSerializedWaits(async () => {
			const store = await this.deps.bots.store();
			const { waitsFile } = store.getPiBotsPaths(this.deps.bots.agentDir());
			const index = await readWaitsIndexFile(waitsFile);
			const current = Object.hasOwn(index.waits, trimmed) ? index.waits[trimmed] : undefined;
			if (!current) return null;
			if (current.status !== "armed") throw new Error(`wait-not-armed: ${trimmed} is ${current.status}`);
			const record: WaitRecord = {
				...current,
				...(nextDeadline !== undefined ? { deadlineAt: nextDeadline } : {}),
				...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
			};
			index.waits[trimmed] = record;
			await writeJsonFileAtomic(waitsFile, index);
			return record;
		});
		if (!updated) return null;
		this.deps.onWaitUpdated?.(trimmed);
		this.notify({ reason: "wait-changed", waitId: trimmed });
		return updated;
	}

	onChanged(listener: (event: ItemsChangedEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	notify(event: ItemsChangedEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				/* isolate listener errors */
			}
		}
	}
}
