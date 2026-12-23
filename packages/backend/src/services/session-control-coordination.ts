import type { ChildWakeupDetails } from "@drone/shared";
import type { ChildBatchWakeupMeta } from "./child-batch-barrier";

const WAKEUP_LINE_RE = /^Child run (run-[A-Za-z0-9_-]+) settled with outcome ([a-z_]+)\./;

export function buildSingleWakeupDetails(
	key: string,
	text: string,
	batchMeta?: ChildBatchWakeupMeta,
): ChildWakeupDetails {
	const match = WAKEUP_LINE_RE.exec(text.trimStart());
	const runId = batchMeta?.runId ?? match?.[1] ?? key.split(":")[0];
	const outcome = batchMeta?.outcome ?? match?.[2] ?? batchMeta?.status;
	return {
		v: 1,
		key,
		kind: "single",
		...(runId ? { runId } : {}),
		...(outcome ? { outcome } : {}),
		...(batchMeta?.botName ? { botName: batchMeta.botName } : {}),
	};
}

export interface ParentWakeup {
	key: string;
	text: string;
	details: ChildWakeupDetails;
}

/** Serializes every writer of a live child session and retains bounded parent wakeups. */
export class SessionControlCoordination {
	private readonly writers = new Map<string, Promise<void>>();
	private readonly wakeups = new Map<string, ParentWakeup[]>();
	private readonly wakeupKeys = new Set<string>();
	private readonly wakeupOrder: string[] = [];

	async writeChild<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
		const previous = this.writers.get(sessionId) ?? Promise.resolve();
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => gate);
		this.writers.set(sessionId, tail);
		await previous;
		try {
			return await write();
		} finally {
			release?.();
			if (this.writers.get(sessionId) === tail) this.writers.delete(sessionId);
		}
	}

	queueWakeup(sessionId: string, key: string, text: string, details: ChildWakeupDetails): boolean {
		if (this.wakeupKeys.has(key)) return false;
		this.wakeupKeys.add(key);
		this.wakeupOrder.push(key);
		if (this.wakeupOrder.length > 2048) {
			const expired = this.wakeupOrder.shift();
			if (expired) this.wakeupKeys.delete(expired);
		}
		const queue = this.wakeups.get(sessionId) ?? [];
		queue.push({ key, text, details });
		this.wakeups.set(sessionId, queue);
		return true;
	}

	peekWakeup(sessionId: string): ParentWakeup | undefined {
		return this.wakeups.get(sessionId)?.[0];
	}

	removeWakeup(sessionId: string, key: string): void {
		const queue = this.wakeups.get(sessionId);
		if (!queue) return;
		const next = queue.filter((item) => item.key !== key);
		if (next.length) this.wakeups.set(sessionId, next);
		else this.wakeups.delete(sessionId);
	}

	forget(sessionId: string): void {
		this.wakeups.delete(sessionId);
	}
}
