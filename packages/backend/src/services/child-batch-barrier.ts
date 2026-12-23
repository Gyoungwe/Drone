import { redactSecrets } from "@gyoungwe/drone-contracts";

export type ChildBatchTerminalStatus = "completed" | "failed" | "aborted" | "needs_input" | "blocked";
export type ChildBatchFlushReason = "all_settled" | "blocked" | "timeout";

export interface ChildBatchMemberRegistration {
	readonly parentSessionId: string;
	readonly batchId: string;
	readonly runId: string;
	readonly botName?: string;
	readonly expectedCount?: number;
	readonly timeoutMs?: number;
}

export interface ChildBatchWakeupMeta {
	readonly batchId?: string;
	readonly runId: string;
	readonly botName?: string;
	readonly expectedCount?: number;
	readonly status: ChildBatchTerminalStatus;
	readonly verdict?: string;
	readonly handoffId?: string;
	readonly reportPath?: string;
	readonly needsInputReason?: string;
}

export interface ChildBatchMemberOutcome extends ChildBatchWakeupMeta {
	readonly parentSessionId: string;
	readonly key: string;
	readonly summary: string;
}

export type BatchSettlementResult =
	| { readonly action: "passthrough"; readonly key: string; readonly text: string }
	| {
			readonly action: "buffered";
			readonly batchId: string;
			readonly settledCount: number;
			readonly totalCount: number;
	  }
	| {
			readonly action: "flush";
			readonly batchId: string;
			readonly reason: ChildBatchFlushReason;
			readonly key: string;
			readonly text: string;
			readonly settledCount: number;
			readonly totalCount: number;
	  };

export interface ChildBatchBarrierOptions {
	readonly defaultTimeoutMs?: number;
	readonly now?: () => number;
	readonly onTimeoutFlush?: (
		parentSessionId: string,
		key: string,
		text: string,
		batchId: string,
	) => void | Promise<void>;
}

interface BatchMemberState {
	readonly runId: string;
	botName?: string;
	status: "running" | ChildBatchTerminalStatus;
	summary?: string;
	verdict?: string;
	handoffId?: string;
	reportPath?: string;
	needsInputReason?: string;
	lastHeartbeatAt: number;
	settledAt?: number;
}

interface BatchState {
	readonly compositeKey: string;
	readonly parentSessionId: string;
	readonly batchId: string;
	expectedCount: number;
	timeoutMs: number;
	flushSeq: number;
	readonly members: Map<string, BatchMemberState>;
	timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_BATCH_TIMEOUT_MS = 300_000;
const MAX_MEMBER_SUMMARY_CHARS = 320;
const MAX_BATCH_SUMMARY_CHARS = 3200;

const normalizeId = (value: string | undefined): string | undefined => {
	const trimmed = typeof value === "string" ? value.trim() : "";
	return trimmed.length > 0 ? trimmed : undefined;
};

const sanitizeLine = (value: string | undefined, maxChars: number): string =>
	value
		? redactSecrets(value, undefined, "[redacted]", { highEntropy: false })
				.replaceAll(/[\r\n\0]+/gu, " ")
				.replaceAll(/\s{2,}/gu, " ")
				.trim()
				.slice(0, maxChars)
		: "";

const isBlockingStatus = (s: ChildBatchTerminalStatus) => s === "needs_input" || s === "blocked";
const isFinalStatus = (s: BatchMemberState["status"]) =>
	s === "completed" || s === "failed" || s === "aborted";

function formatMemberLine(m: BatchMemberState): string {
	const label = m.botName ? `${m.botName} (${m.runId})` : m.runId;
	const meta = [
		`status=${m.status}`,
		m.verdict && `verdict=${m.verdict}`,
		m.handoffId && `handoffId=${m.handoffId}`,
	].filter(Boolean);
	const parts = [`- ${label} [${meta.join(", ")}]`];
	if (m.needsInputReason) parts.push(`blocking: ${sanitizeLine(m.needsInputReason, 160)}`);
	if (m.summary) parts.push(sanitizeLine(m.summary, MAX_MEMBER_SUMMARY_CHARS));
	if (m.reportPath) parts.push(`report: ${sanitizeLine(m.reportPath, 160)}`);
	return parts.join(" | ");
}

function formatBatchSummary(batch: BatchState, reason: ChildBatchFlushReason): string {
	const members = [...batch.members.values()];
	const total = Math.max(batch.expectedCount, members.length);
	const settled = members.filter((m) => m.status !== "running").length;
	const header = `Child batch ${batch.batchId} wakeup (${settled}/${total} settled, reason=${reason}).`;
	const instruction =
		reason === "blocked"
			? "有子助手进入阻塞/需人工输入状态，请优先处理阻塞项，其余成员仍在运行或已汇总。"
			: reason === "timeout"
				? "批次等待超时兜底触发，以上为当前已收集摘要及仍在运行成员状态。"
				: "整批并行子助手已全部终态，请直接综合以上回执向用户汇报，无需重复等待。";
	const budget = Math.max(0, MAX_BATCH_SUMMARY_CHARS - header.length - instruction.length - 4);
	return `${header}\n${members.map(formatMemberLine).join("\n").slice(0, budget)}\n${instruction}`.slice(
		0,
		MAX_BATCH_SUMMARY_CHARS,
	);
}

/** Coalesces parallel child-session completions per parent into one structured wakeup, flushing immediately on block/timeout. */
export class ChildBatchBarrier {
	private readonly batches = new Map<string, BatchState>();
	private readonly runToBatch = new Map<string, string>();
	private readonly defaultTimeoutMs: number;
	private readonly now: () => number;
	private readonly onTimeoutFlush?: ChildBatchBarrierOptions["onTimeoutFlush"];

	constructor(options: ChildBatchBarrierOptions = {}) {
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS;
		this.now = options.now ?? Date.now;
		this.onTimeoutFlush = options.onTimeoutFlush;
	}

	registerMember(input: ChildBatchMemberRegistration): void {
		const batchId = normalizeId(input.batchId);
		const runId = normalizeId(input.runId);
		if (!batchId || !runId) return;
		const compositeKey = `${input.parentSessionId}::${batchId}`;
		const now = this.now();
		let batch = this.batches.get(compositeKey);
		if (!batch) {
			batch = {
				compositeKey,
				parentSessionId: input.parentSessionId,
				batchId,
				expectedCount: Math.max(1, input.expectedCount ?? 1),
				timeoutMs: Math.max(1, input.timeoutMs ?? this.defaultTimeoutMs),
				flushSeq: 0,
				members: new Map(),
			};
			this.batches.set(compositeKey, batch);
		} else {
			if (input.expectedCount && input.expectedCount > batch.expectedCount)
				batch.expectedCount = input.expectedCount;
			if (input.timeoutMs && input.timeoutMs > 0) batch.timeoutMs = input.timeoutMs;
		}
		const existing = batch.members.get(runId);
		if (existing) {
			if (input.botName) existing.botName = input.botName;
			existing.lastHeartbeatAt = now;
		} else {
			batch.members.set(runId, {
				runId,
				...(input.botName ? { botName: input.botName } : {}),
				status: "running",
				lastHeartbeatAt: now,
			});
		}
		this.runToBatch.set(runId, compositeKey);
		this.armTimer(batch);
	}

	heartbeat(parentSessionId: string, batchId: string, runId: string): boolean {
		const b = normalizeId(batchId);
		const r = normalizeId(runId);
		return b && r ? this.touchMember(this.batches.get(`${parentSessionId}::${b}`), r) : false;
	}

	heartbeatByRun(runId: string): boolean {
		const r = normalizeId(runId);
		const key = r ? this.runToBatch.get(r) : undefined;
		return r && key ? this.touchMember(this.batches.get(key), r) : false;
	}

	recordSettled(input: ChildBatchMemberOutcome): BatchSettlementResult {
		const batchId = normalizeId(input.batchId);
		const batch = batchId ? this.batches.get(`${input.parentSessionId}::${batchId}`) : undefined;
		if (!batch) return { action: "passthrough", key: input.key, text: input.summary };
		if (Math.max(batch.expectedCount, batch.members.size) <= 1 && batch.members.size <= 1) {
			this.deleteBatch(batch);
			return { action: "passthrough", key: input.key, text: input.summary };
		}
		const now = this.now();
		const member = batch.members.get(input.runId) ?? {
			runId: input.runId,
			status: "running" as const,
			lastHeartbeatAt: now,
		};
		Object.assign(member, {
			...(input.botName ? { botName: input.botName } : {}),
			status: input.status,
			summary: input.summary,
			verdict: input.verdict,
			handoffId: input.handoffId,
			reportPath: input.reportPath,
			needsInputReason: input.needsInputReason,
			lastHeartbeatAt: now,
			settledAt: now,
		});
		batch.members.set(input.runId, member);
		this.runToBatch.set(input.runId, batch.compositeKey);
		const settledCount = [...batch.members.values()].filter((m) => m.status !== "running").length;
		const totalCount = Math.max(batch.expectedCount, batch.members.size);
		if (isBlockingStatus(input.status))
			return this.buildFlush(batch, "blocked", settledCount, totalCount, false);
		if (
			batch.members.size >= batch.expectedCount &&
			[...batch.members.values()].every((m) => isFinalStatus(m.status))
		) {
			return this.buildFlush(batch, "all_settled", settledCount, totalCount, true);
		}
		this.armTimer(batch);
		return { action: "buffered", batchId: batch.batchId, settledCount, totalCount };
	}

	forgetSession(parentSessionId: string): void {
		for (const batch of [...this.batches.values()])
			if (batch.parentSessionId === parentSessionId) this.deleteBatch(batch);
	}

	dispose(): void {
		for (const batch of [...this.batches.values()]) this.deleteBatch(batch);
	}

	private touchMember(batch: BatchState | undefined, runId: string): boolean {
		const member = batch?.members.get(runId);
		if (!batch || !member) return false;
		member.lastHeartbeatAt = this.now();
		this.armTimer(batch);
		return true;
	}

	private buildFlush(
		batch: BatchState,
		reason: ChildBatchFlushReason,
		settledCount: number,
		totalCount: number,
		removeBatch: boolean,
	): Extract<BatchSettlementResult, { action: "flush" }> {
		batch.flushSeq += 1;
		const key = `batch:${batch.batchId}:${batch.flushSeq}:${reason}`;
		const text = formatBatchSummary(batch, reason);
		if (removeBatch) this.deleteBatch(batch);
		else this.armTimer(batch);
		return { action: "flush", batchId: batch.batchId, reason, key, text, settledCount, totalCount };
	}

	private armTimer(batch: BatchState): void {
		if (batch.timer) clearTimeout(batch.timer);
		if (!this.onTimeoutFlush || !Number.isFinite(batch.timeoutMs) || batch.timeoutMs <= 0) return;
		batch.timer = setTimeout(() => {
			batch.timer = undefined;
			if (this.batches.get(batch.compositeKey) !== batch) return;
			const settledCount = [...batch.members.values()].filter((m) => m.status !== "running").length;
			const totalCount = Math.max(batch.expectedCount, batch.members.size);
			const flushed = this.buildFlush(batch, "timeout", settledCount, totalCount, true);
			void Promise.resolve(
				this.onTimeoutFlush?.(batch.parentSessionId, flushed.key, flushed.text, batch.batchId),
			).catch(() => undefined);
		}, batch.timeoutMs);
		batch.timer.unref?.();
	}

	private deleteBatch(batch: BatchState): void {
		if (batch.timer) clearTimeout(batch.timer);
		batch.timer = undefined;
		this.batches.delete(batch.compositeKey);
		for (const runId of batch.members.keys()) {
			if (this.runToBatch.get(runId) === batch.compositeKey) this.runToBatch.delete(runId);
		}
	}
}
