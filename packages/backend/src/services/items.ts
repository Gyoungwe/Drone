import type { ItemFilter, ItemRecord, ItemsChangedEvent, WaitFilter, WaitRecord } from "@drone/shared";
import type { BotHostRuntime } from "../bots/host-runtime";

export interface ItemsServicePort {
	listItems(filter?: ItemFilter): Promise<ItemRecord[]>;
	getItem(itemId: string): Promise<ItemRecord | null>;
	answerItem(itemId: string, choiceOrText: string): Promise<ItemRecord | null>;
	listWaits(filter?: WaitFilter): Promise<WaitRecord[]>;
	onChanged(listener: (event: ItemsChangedEvent) => void): () => void;
}

export interface ItemsServiceDeps {
	readonly bots: BotHostRuntime;
	/** Sends `/item answer <id> <choiceOrText>` into a live or newly created session for the item's project. */
	readonly sendAnswerCommand: (item: ItemRecord, command: string) => Promise<void>;
}

/**
 * B3 Research Items & Waits service: all reads go through `@gyoungwe/pi-bots/store`,
 * and answering a pending ask routes through `/item answer <id> <choiceOrText>`.
 */
export class ItemsService implements ItemsServicePort {
	private readonly listeners = new Set<(event: ItemsChangedEvent) => void>();

	constructor(private readonly deps: ItemsServiceDeps) {}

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

	async listWaits(filter?: WaitFilter): Promise<WaitRecord[]> {
		const store = await this.deps.bots.store();
		return store.readWaits(filter, this.deps.bots.agentDir()) as WaitRecord[];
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
