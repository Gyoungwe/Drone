import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** One application ceiling shared by generic native agents and knowledge specialists. */
const MAX_ACTIVE = 3,
	MAX_QUEUED = 32;
/** Host-dispatched (background) work never takes the last slot: one always stays for the user. */
export const BACKGROUND_SLOT_LIMIT = MAX_ACTIVE - 1;
interface Waiter {
	key: string;
	limit: number;
	background: boolean;
	signal?: AbortSignal;
	resolve: () => void;
	reject: (e: Error) => void;
	abort: () => void;
}
let active = 0;
const byProject = new Map<string, number>(),
	queue: Waiter[] = [];
const nativeRuns = new AsyncLocalStorage<{ key: string; held: boolean }>();
const backgroundWork = new AsyncLocalStorage<true>(),
	background = { active: 0 },
	releaseListeners = new Set<() => void>();

/** Runs work as host-dispatched background work: its slot waits count against the background limit. */
export function runAsBackground<T>(work: () => Promise<T>): Promise<T> {
	return backgroundWork.run(true, work);
}
/** Whether a background run could take a slot right now (it still waits in the queue if it races). */
export function backgroundSlotFree(): boolean {
	return active < MAX_ACTIVE && background.active < BACKGROUND_SLOT_LIMIT;
}
/** Called after any slot is released (the dispatcher re-checks its queue). */
export function onNativeSlotReleased(listener: () => void): () => void {
	releaseListeners.add(listener);
	return () => releaseListeners.delete(listener);
}

export function nativeSubagentSlotCounts(cwd: string): { active: number; project: number } {
	return { active, project: byProject.get(resolve(cwd)) ?? 0 };
}

/** Only the host's live native run can lend its slot to a nested plugin invocation. */
export function inheritNativeSubagentSlot(cwd: string): (() => void) | undefined {
	const run = nativeRuns.getStore();
	if (run?.held && run.key === resolve(cwd)) return () => undefined;
	return undefined;
}
/** 本项目并发上限（.pi/research-workspace.json maxConcurrentSubagents ∈ 1–3，缺省 3）；面板「运行槽」展示同源 */
export async function nativeSubagentProjectLimit(cwd: string): Promise<number> {
	try {
		const config = JSON.parse(await readFile(join(cwd, ".pi/research-workspace.json"), "utf8"));
		return [1, 2, 3].includes(config.maxConcurrentSubagents) ? config.maxConcurrentSubagents : 3;
	} catch {
		return 3;
	}
}
function drain() {
	for (let i = 0; i < queue.length && active < MAX_ACTIVE; ) {
		const item = queue[i];
		if (!item) break;
		if (
			(byProject.get(item.key) || 0) >= item.limit ||
			(item.background && background.active >= BACKGROUND_SLOT_LIMIT)
		) {
			i++;
			continue;
		}
		queue.splice(i, 1);
		item.signal?.removeEventListener("abort", item.abort);
		active++;
		if (item.background) background.active++;
		byProject.set(item.key, (byProject.get(item.key) || 0) + 1);
		item.resolve();
	}
}
/** Waits for a slot like withNativeSubagentSlot; the returned release is idempotent. */
export async function acquireNativeSubagentSlot(
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<() => void> {
	signal?.throwIfAborted();
	const key = resolve(cwd),
		isBackground = backgroundWork.getStore() === true,
		limit = await nativeSubagentProjectLimit(cwd);
	signal?.throwIfAborted();
	if (queue.length >= MAX_QUEUED) throw new Error("Native subagent queue is full");
	await new Promise<void>((resolveSlot, reject) => {
		const item: Waiter = {
			key,
			limit,
			background: isBackground,
			signal,
			resolve: resolveSlot,
			reject,
			abort: () => {
				const at = queue.indexOf(item);
				if (at >= 0) {
					queue.splice(at, 1);
					reject(new Error("Native subagent cancelled while queued"));
					drain();
				}
			},
		};
		queue.push(item);
		signal?.addEventListener("abort", item.abort, { once: true });
		drain();
	});
	let released = false;
	return () => {
		if (released) return;
		released = true;
		active--;
		if (isBackground) background.active--;
		const count = (byProject.get(key) || 1) - 1;
		if (count) byProject.set(key, count);
		else byProject.delete(key);
		drain();
		for (const listener of releaseListeners) listener();
	};
}
export async function withNativeSubagentSlot<T>(
	cwd: string,
	signal: AbortSignal | undefined,
	work: () => Promise<T>,
): Promise<T> {
	const release = await acquireNativeSubagentSlot(cwd, signal);
	const run = { key: resolve(cwd), held: true };
	try {
		signal?.throwIfAborted();
		return await nativeRuns.run(run, work);
	} finally {
		// Async callbacks can outlive work; their inherited context must stop lending this slot.
		run.held = false;
		release();
	}
}
