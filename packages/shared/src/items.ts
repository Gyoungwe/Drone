/** Research Items & Waits domain types (schema owned by `@gyoungwe/pi-bots/store`). */
export type ItemStatus = "in_progress" | "waiting" | "needs_you" | "done" | "cancelled";

export interface ItemAsk {
	id: string;
	question: string;
	options?: string[];
	recommended?: number;
	answer?: string;
	answeredAt?: string;
}

export interface ItemComment {
	id: string;
	author: string;
	text: string;
	createdAt: string;
}

export interface ItemRecord {
	id: string;
	projectId: string;
	title: string;
	doneMeans: string;
	description?: string;
	status: ItemStatus;
	waitingOn?: string;
	asks: ItemAsk[];
	comments: ItemComment[];
	linkedSessions: string[];
	linkedRuns: string[];
	linkedHandoffs: string[];
	linkedArtifacts: string[];
	version: number;
	createdAt: string;
	updatedAt: string;
}

export interface ItemFilter {
	projectId?: string;
	status?: ItemStatus | ItemStatus[];
	limit?: number;
}

export type WaitEventTopic =
	| "compute.job_finished"
	| "handoff.completed"
	| "zotero.item_added"
	| "knowledge.changed";

export type WaitStatus = "armed" | "fired" | "expired" | "cancelled";

export interface WaitRecord {
	id: string;
	itemId?: string;
	botId: string;
	projectId?: string;
	projectDir?: string;
	eventTopic?: WaitEventTopic;
	matchFilter?: Record<string, string>;
	deadlineAt?: string;
	prompt: string;
	once: true;
	status: WaitStatus;
	createdAt: string;
	firedAt?: string;
	firedReason?: string;
}

export interface WaitFilter {
	botId?: string;
	projectId?: string;
	projectDir?: string;
	itemId?: string;
	status?: WaitStatus;
	eventTopic?: WaitEventTopic;
}

export interface WaitUpdateInput {
	id: string;
	deadlineAt?: string;
	prompt?: string;
}

export interface ItemsChangedEvent {
	reason: string;
	itemId?: string;
	waitId?: string;
}
