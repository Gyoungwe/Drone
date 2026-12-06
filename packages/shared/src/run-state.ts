import { isUserAbortError } from "./errors";

/** 运行中间态（P14）。 */
export type RunState =
	| "Idle"
	| "Optimistic"
	| "HostInit"
	| "Thinking"
	| "Planning"
	| "Running"
	| "AwaitingInput"
	| "Streaming"
	| "Delivered"
	| "Stopped"
	| "Error";

/** 思考计时：进行中「思考中 Ns」，结束定格「深度思考 X.Xs」。 */
export function thinkingLabel(startedAt: number, endedAt: number | null, now: number, zh: boolean): string {
	if (endedAt == null) {
		const s = Math.max(0, Math.floor((now - startedAt) / 1000));
		return zh ? `思考中 ${s}s` : `Thinking ${s}s`;
	}
	const s = Math.max(0, (endedAt - startedAt) / 1000).toFixed(1);
	return zh ? `深度思考 ${s}s` : `Thought for ${s}s`;
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

/** 窗口标题 `(n)` 前缀；n=0 去掉前缀。幂等。 */
export function attentionTitle(base: string, count: number): string {
	const clean = base.replace(/^\(\d+\)\s*/, "");
	return count > 0 ? `(${count}) ${clean}` : clean;
}

/** 侧栏「进行中」分组：运行中 / 等待输入的会话排在顶部，其余保持原顺序。 */
export function groupRunningFirst<T>(
	items: readonly T[],
	isRunning: (item: T) => boolean,
): { running: T[]; rest: T[] } {
	const running: T[] = [];
	const rest: T[] = [];
	for (const item of items) (isRunning(item) ? running : rest).push(item);
	return { running, rest };
}

/** Optimistic：客户端在发送前生成的两个 id，随 prompt 一起发出并由回执原样带回，用于对账。 */
export interface PromptIds {
	clientMessageId: string;
	assistantMessageId: string;
}

function uuid(): string {
	const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
	if (c?.randomUUID) return c.randomUUID();
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function newPromptIds(): PromptIds {
	return { clientMessageId: `u-${uuid()}`, assistantMessageId: `a-${uuid()}` };
}

/** 回执是否与本次发送的 id 一致（旧后端不回 id 时视为一致，保持兼容）。 */
export function receiptMatches(
	receipt: { clientMessageId?: string; assistantMessageId?: string } | null | undefined,
	ids: PromptIds,
): boolean {
	if (!receipt || receipt.clientMessageId === undefined) return true;
	return (
		receipt.clientMessageId === ids.clientMessageId && receipt.assistantMessageId === ids.assistantMessageId
	);
}

/** Stopped：一轮是否被用户停止（SDK 用 stopReason=aborted，或 error + 中止文案）。 */
export function isStoppedTurn(stopReason: unknown, errorMessage: unknown): boolean {
	if (stopReason === "aborted") return true;
	return stopReason === "error" && typeof errorMessage === "string" && isUserAbortError(errorMessage);
}
