import type { TaintTrustTier } from "@gyoungwe/drone-contracts";
import { loadPiBotsBatchProtocolSync, type PiBotsBatchFlushReason } from "../extensions/pi-bots-bridge";
import {
	formatBatchSummaryWithFallback,
	resolveBatchFlushReasonWithFallback,
	toBatchMemberSnapshot,
} from "./child-batch-meta";

const FALLBACK_BATCH_FLUSH_REASONS = ["all_settled", "needs_input", "blocked", "failed", "timeout"] as const;

export const BATCH_FLUSH_REASONS: readonly PiBotsBatchFlushReason[] =
	loadPiBotsBatchProtocolSync()?.BATCH_FLUSH_REASONS ?? FALLBACK_BATCH_FLUSH_REASONS;

export type ChildBatchTerminalStatus = "completed" | "failed" | "aborted" | "needs_input" | "blocked";
export type ChildBatchFlushReason = PiBotsBatchFlushReason;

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
	readonly outcome?: string;
	readonly verdict?: string;
	readonly handoffId?: string;
	readonly reportPath?: string;
	readonly needsInputReason?: string;
	readonly tainted?: boolean;
	readonly trustTier?: TaintTrustTier;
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
	readonly extensionRoots?: readonly string[];
	readonly onTimeoutFlush?: (
		parentSessionId: string,
		key: string,
		text: string,
		batchId: string,
		settledCount?: number,
		totalCount?: number,
	) => void | Promise<void>;
}

interface BatchMemberState {
	readonly runId: string;
	botName?: string;
	status: "running" | ChildBatchTerminalStatus;
	outcome?: string;
	summary?: string;
	verdict?: string;
	handoffId?: string;
	reportPath?: string;
	needsInputReason?: string;
	tainted?: boolean;
	trustTier?: TaintTrustTier;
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
const MAX_BATCHES_PER_PARENT = 32;
const MAX_MEMBERS_PER_BATCH = 64;
const MAX_SETTLED_HISTORY = 256;

const normalizeId = (value: string | undefined): string | undefined => {
	const trimmed = typeof value === "string" ? value.trim() : "";
	return trimmed.length > 0 ? trimmed : undefined;
};

const isImmediateFlushStatus = (s: ChildBatchTerminalStatus) => s === "needs_input" || s === "blocked";

function isDuplicateOutcome(existing: BatchMemberState | undefined, input: ChildBatchMemberOutcome): boolean {
	return Boolean(
		existing &&
			existing.status !== "running" &&
			existing.status === input.status &&
			existing.outcome === input.outcome &&
			existing.summary === input.summary &&
			existing.needsInputReason === input.needsInputReason &&
			existing.handoffId === input.handoffId,
	);
}

function applyOutcome(member: BatchMemberState, input: ChildBatchMemberOutcome, now: number): void {
	Object.assign(member, {
		...(input.botName ? { botName: input.botName } : {}),
		status: input.status,
		outcome: input.outcome,
		summary: input.summary,
		verdict: input.verdict,
		handoffId: input.handoffId,
		reportPath: input.reportPath,
		needsInputReason: input.needsInputReason,
		...(input.tainted !== undefined ? { tainted: input.tainted } : {}),
		...(input.trustTier !== undefined ? { trustTier: input.trustTier } : {}),
		lastHeartbeatAt: now,
		settledAt: now,
	});
}

/** Coalesces parallel child-session completions per parent into one structured wakeup via `@gyoungwe/pi-bots` batch protocol. */
export class ChildBatchBarrier {
	private readonly batches = new Map<string, BatchState>();
	private readonly runToBatch = new Map<string, string>();
	private readonly settledBatches = new Set<string>();
	private readonly defaultTimeoutMs: number;
	private readonly now: () => number;
	private readonly extensionRoots?: readonly string[];
	private readonly onTimeoutFlush?: ChildBatchBarrierOptions["onTimeoutFlush"];

	constructor(options: ChildBatchBarrierOptions = {}) {
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS;
		this.now = options.now ?? Date.now;
		this.extensionRoots = options.extensionRoots;
		this.onTimeoutFlush = options.onTimeoutFlush;
	}

	registerMember(input: ChildBatchMemberRegistration): void {
		const batchId = normalizeId(input.batchId);
		const runId = normalizeId(input.runId);
		if (!batchId || !runId) return;
		const compositeKey = `${input.parentSessionId}::${batchId}`;
		if (this.settledBatches.has(compositeKey)) return;
		const now = this.now();
		let batch = this.batches.get(compositeKey);
		if (!batch) {
			if (this.countParentBatches(input.parentSessionId) >= MAX_BATCHES_PER_PARENT) return;
			batch = {
				compositeKey,
				parentSessionId: input.parentSessionId,
				batchId,
				expectedCount: Math.max(1, Math.min(MAX_MEMBERS_PER_BATCH, input.expectedCount ?? 1)),
				timeoutMs: Math.max(1, input.timeoutMs ?? this.defaultTimeoutMs),
				flushSeq: 0,
				members: new Map(),
			};
			this.batches.set(compositeKey, batch);
		} else {
			if (input.expectedCount && input.expectedCount > batch.expectedCount)
				batch.expectedCount = Math.min(MAX_MEMBERS_PER_BATCH, input.expectedCount);
			if (input.timeoutMs && input.timeoutMs > 0) batch.timeoutMs = input.timeoutMs;
		}
		const existing = batch.members.get(runId);
		if (existing) {
			if (input.botName) existing.botName = input.botName;
			existing.lastHeartbeatAt = now;
		} else if (batch.members.size < MAX_MEMBERS_PER_BATCH) {
			batch.members.set(runId, {
				runId,
				...(input.botName ? { botName: input.botName } : {}),
				status: "running",
				lastHeartbeatAt: now,
			});
		} else return;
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
		const compositeKey = batchId ? `${input.parentSessionId}::${batchId}` : undefined;
		const batch = compositeKey ? this.batches.get(compositeKey) : undefined;
		if (!batch || (compositeKey && this.settledBatches.has(compositeKey))) {
			return { action: "passthrough", key: input.key, text: input.summary };
		}
		if (Math.max(batch.expectedCount, batch.members.size) <= 1 && batch.members.size <= 1) {
			this.deleteBatch(batch, true);
			return { action: "passthrough", key: input.key, text: input.summary };
		}
		const existing = batch.members.get(input.runId);
		if (!existing && batch.members.size >= MAX_MEMBERS_PER_BATCH) {
			return { action: "passthrough", key: input.key, text: input.summary };
		}
		if (isDuplicateOutcome(existing, input)) {
			const settledCount = [...batch.members.values()].filter((m) => m.status !== "running").length;
			return {
				action: "buffered",
				batchId: batch.batchId,
				settledCount,
				totalCount: Math.max(batch.expectedCount, batch.members.size),
			};
		}
		const now = this.now();
		const member = existing ?? { runId: input.runId, status: "running" as const, lastHeartbeatAt: now };
		applyOutcome(member, input, now);
		batch.members.set(input.runId, member);
		this.runToBatch.set(input.runId, batch.compositeKey);
		const members = [...batch.members.values()];
		const settledCount = members.filter((m) => m.status !== "running").length;
		const totalCount = Math.max(batch.expectedCount, members.length);
		const noRunningLeft = members.length >= batch.expectedCount && settledCount === members.length;
		if (isImmediateFlushStatus(input.status) || noRunningLeft) {
			return this.buildFlush(batch, false, settledCount, totalCount, noRunningLeft);
		}
		this.armTimer(batch);
		return { action: "buffered", batchId: batch.batchId, settledCount, totalCount };
	}

	forgetSession(parentSessionId: string): void {
		for (const batch of [...this.batches.values()])
			if (batch.parentSessionId === parentSessionId) this.deleteBatch(batch, false);
		const prefix = `${parentSessionId}::`;
		for (const key of [...this.settledBatches]) if (key.startsWith(prefix)) this.settledBatches.delete(key);
	}

	dispose(): void {
		for (const batch of [...this.batches.values()]) this.deleteBatch(batch, false);
		this.settledBatches.clear();
	}

	private countParentBatches(parentSessionId: string): number {
		let count = 0;
		for (const batch of this.batches.values()) if (batch.parentSessionId === parentSessionId) count += 1;
		return count;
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
		timedOut: boolean,
		settledCount: number,
		totalCount: number,
		removeBatch: boolean,
	): Extract<BatchSettlementResult, { action: "flush" }> {
		const members = [...batch.members.values()];
		const snapshots = members.map((m, idx) => toBatchMemberSnapshot(m, idx, this.extensionRoots));
		const reason = resolveBatchFlushReasonWithFallback(snapshots, timedOut, this.extensionRoots);
		batch.flushSeq += 1;
		const protocol = loadPiBotsBatchProtocolSync(this.extensionRoots);
		const key = protocol
			? protocol.formatBatchWakeupKey(batch.batchId, batch.flushSeq, reason)
			: `batch:${batch.batchId}:${batch.flushSeq}:${reason}`;
		const text = formatBatchSummaryWithFallback({
			batchId: batch.batchId,
			reason,
			members,
			snapshots,
			settledCount,
			totalCount,
			extensionRoots: this.extensionRoots,
		});
		if (removeBatch) this.deleteBatch(batch, true);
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
			const flushed = this.buildFlush(batch, true, settledCount, totalCount, true);
			const flush = this.onTimeoutFlush;
			void Promise.resolve(
				flush?.(batch.parentSessionId, flushed.key, flushed.text, batch.batchId, settledCount, totalCount),
			).catch(() => undefined);
		}, batch.timeoutMs);
		batch.timer.unref?.();
	}

	private deleteBatch(batch: BatchState, rememberSettled: boolean): void {
		if (batch.timer) clearTimeout(batch.timer);
		batch.timer = undefined;
		this.batches.delete(batch.compositeKey);
		if (rememberSettled) {
			this.settledBatches.add(batch.compositeKey);
			if (this.settledBatches.size > MAX_SETTLED_HISTORY) {
				const oldest = this.settledBatches.values().next().value;
				if (oldest) this.settledBatches.delete(oldest);
			}
		}
		for (const runId of batch.members.keys()) {
			if (this.runToBatch.get(runId) === batch.compositeKey) this.runToBatch.delete(runId);
		}
	}
}
