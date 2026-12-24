import {
	CHILD_WAKEUP_CUSTOM_TYPE,
	type ChildWakeupDetails,
	type ImageInput,
	type PromptReceipt,
} from "@drone/shared";
import { redactSecrets } from "@gyoungwe/drone-contracts";
import { createLogger } from "../log";
import { QUEUE_FULL_MESSAGE } from "../session/pending-queue";
import type { RegisteredSession } from "../session/registry";
import {
	ChildBatchBarrier,
	type ChildBatchMemberOutcome,
	type ChildBatchMemberRegistration,
	type ChildBatchWakeupMeta,
} from "./child-batch-barrier";
import type { SessionControlHost } from "./session-control";
import { buildSingleWakeupDetails, SessionControlCoordination } from "./session-control-coordination";

const log = createLogger("backend");
const DEFAULT_WAKEUP_RETRY_DELAYS_MS = [1000, 3000, 8000] as const;
const redactReason = (err: unknown) =>
	redactSecrets(err instanceof Error ? err.message : String(err), undefined, "[redacted]", {
		highEntropy: false,
	}).slice(0, 200);

export interface LiveChildSessionControlOptions {
	readonly wakeupRetryDelaysMs?: readonly number[];
	readonly batchTimeoutMs?: number;
}

type WakeupHost = Pick<SessionControlHost, "registry" | "requireSession"> &
	Partial<Pick<SessionControlHost, "sessionEngine" | "recovery" | "flushPendingReload">>;

type Prompt = (
	sessionId: string,
	text: string,
	mode: "steer" | "followUp",
	images?: ImageInput[],
	requestId?: string,
) => Promise<PromptReceipt>;

/** One write queue shared by the parent extension and user controls for each live child. */
export class LiveChildSessionControl {
	private readonly coordination = new SessionControlCoordination();
	private readonly retryDelays: readonly number[];
	private readonly wakeupRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly wakeupRetryCounts = new Map<string, number>();
	private readonly batchBarrier: ChildBatchBarrier;

	constructor(
		private readonly host: WakeupHost,
		private readonly prompt: Prompt,
		options?: LiveChildSessionControlOptions,
	) {
		this.retryDelays = options?.wakeupRetryDelaysMs ?? DEFAULT_WAKEUP_RETRY_DELAYS_MS;
		this.batchBarrier = new ChildBatchBarrier({
			defaultTimeoutMs: options?.batchTimeoutMs,
			onTimeoutFlush: (parentSessionId, key, text, batchId, settledCount, totalCount) =>
				this.enqueuePreparedWakeup(parentSessionId, key, text, {
					v: 1,
					key,
					kind: "batch",
					batchId,
					outcome: "timeout",
					...(settledCount !== undefined ? { settledCount } : {}),
					...(totalCount !== undefined ? { expectedCount: totalCount } : {}),
				}).then(() => undefined),
		});
	}

	async send(
		sessionId: string,
		parentSessionId: string,
		message: string,
		mode: "steer" | "followUp",
		source: "user" | "parent",
		images?: ImageInput[],
		requestId?: string,
	): Promise<PromptReceipt> {
		const text = message.trim();
		if (!text) throw new Error("Child session message cannot be empty");
		const prefix = text.startsWith(`[${source}]`) ? "" : `[${source} ${mode}] `;
		const owner = this.requireChild(sessionId, parentSessionId);
		return this.coordination.writeChild(sessionId, async () => {
			const current = this.requireChild(sessionId, parentSessionId);
			if (current !== owner) throw new Error("Child session changed before the message was sent");
			return this.prompt(sessionId, `${prefix}${text}`, mode, images, requestId);
		});
	}

	operate<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
		const owner = this.requireLiveChild(sessionId);
		return this.coordination.writeChild(sessionId, async () => {
			if (this.requireLiveChild(sessionId) !== owner)
				throw new Error("Child session changed before the operation was applied");
			return operation();
		});
	}

	async stop(sessionId: string, parentSessionId: string, abort: () => Promise<void>): Promise<void> {
		const owner = this.requireChild(sessionId, parentSessionId);
		await this.coordination.writeChild(sessionId, async () => {
			const current = this.requireChild(sessionId, parentSessionId);
			if (current !== owner) throw new Error("Child session changed before it was stopped");
			current.wakeupSuppressed = true;
			await abort();
		});
	}

	start(sessionId: string, parentSessionId: string, start: () => Promise<void>): Promise<void> {
		const owner = this.requireChild(sessionId, parentSessionId);
		return this.coordination.writeChild(sessionId, async () => {
			if (this.requireChild(sessionId, parentSessionId) !== owner)
				throw new Error("Child session changed before it started");
			await start();
		});
	}

	registerBatchMember(input: ChildBatchMemberRegistration): void {
		this.batchBarrier.registerMember(input);
	}

	recordBatchHeartbeat(parentSessionId: string, batchId: string, runId: string): boolean {
		return this.batchBarrier.heartbeat(parentSessionId, batchId, runId);
	}

	recordRunHeartbeat(runId: string): boolean {
		return this.batchBarrier.heartbeatByRun(runId);
	}

	async enqueueBatchWakeup(input: ChildBatchMemberOutcome): Promise<boolean> {
		return this.enqueueWakeup(input.parentSessionId, input.key, input.summary, {
			batchId: input.batchId,
			runId: input.runId,
			botName: input.botName,
			expectedCount: input.expectedCount,
			status: input.status,
			outcome: input.outcome,
			verdict: input.verdict,
			handoffId: input.handoffId,
			reportPath: input.reportPath,
			needsInputReason: input.needsInputReason,
			tainted: input.tainted,
			trustTier: input.trustTier,
		});
	}

	async enqueueWakeup(
		sessionId: string,
		key: string,
		text: string,
		batchMeta?: ChildBatchWakeupMeta,
	): Promise<boolean> {
		const entry = this.host.registry.get(sessionId);
		if (!entry || entry.wakeupSuppressed || entry.readOnly || !text.trim()) {
			log.info("parent wakeup rejected", sessionId, {
				key,
				reason: !entry
					? "missing_session"
					: entry.wakeupSuppressed
						? "wakeup_suppressed"
						: entry.readOnly
							? "read_only"
							: "empty_summary",
			});
			return false;
		}
		const resolved = this.resolveBatchWakeup(sessionId, key, text, batchMeta);
		if (!resolved) return true;
		return this.enqueuePreparedWakeup(sessionId, resolved.key, resolved.text, resolved.details);
	}

	private async enqueuePreparedWakeup(
		sessionId: string,
		key: string,
		text: string,
		details: ChildWakeupDetails,
	): Promise<boolean> {
		const entry = this.host.registry.get(sessionId);
		if (!entry || entry.wakeupSuppressed || entry.readOnly || !text.trim()) return false;
		this.coordination.queueWakeup(sessionId, key, text, details);
		await this.flushWakeups(sessionId);
		const current = this.host.registry.get(sessionId);
		if (!current || current.wakeupSuppressed || current.readOnly) return false;
		return true;
	}

	private resolveBatchWakeup(
		sessionId: string,
		key: string,
		text: string,
		batchMeta?: ChildBatchWakeupMeta,
	): { key: string; text: string; details: ChildWakeupDetails } | undefined {
		if (!batchMeta?.batchId) {
			return { key, text, details: buildSingleWakeupDetails(key, text, batchMeta) };
		}
		if (batchMeta.expectedCount && batchMeta.expectedCount > 1) {
			this.batchBarrier.registerMember({
				parentSessionId: sessionId,
				batchId: batchMeta.batchId,
				runId: batchMeta.runId,
				botName: batchMeta.botName,
				expectedCount: batchMeta.expectedCount,
			});
		}
		const settlement = this.batchBarrier.recordSettled({
			parentSessionId: sessionId,
			batchId: batchMeta.batchId,
			runId: batchMeta.runId,
			key,
			botName: batchMeta.botName,
			status: batchMeta.status,
			outcome: batchMeta.outcome,
			summary: text,
			verdict: batchMeta.verdict,
			handoffId: batchMeta.handoffId,
			reportPath: batchMeta.reportPath,
			needsInputReason: batchMeta.needsInputReason,
			tainted: batchMeta.tainted,
			trustTier: batchMeta.trustTier,
		});
		if (settlement.action === "buffered") {
			log.info("child batch completion buffered", sessionId, {
				batchId: settlement.batchId,
				runId: batchMeta.runId,
				settledCount: settlement.settledCount,
				totalCount: settlement.totalCount,
			});
			return undefined;
		}
		if (settlement.action === "passthrough") {
			return {
				key: settlement.key,
				text: settlement.text,
				details: buildSingleWakeupDetails(settlement.key, settlement.text, batchMeta),
			};
		}
		return {
			key: settlement.key,
			text: settlement.text,
			details: {
				v: 1,
				key: settlement.key,
				kind: "batch",
				batchId: settlement.batchId,
				outcome: settlement.reason,
				settledCount: settlement.settledCount,
				expectedCount: settlement.totalCount,
			},
		};
	}

	/** Overlapping flushes (new wakeup + parent agent_settled) drain one at a time so none repeats. */
	flushWakeups(sessionId: string): Promise<void> {
		return this.coordination.writeChild(`wakeup:${sessionId}`, () => this.drainWakeups(sessionId));
	}

	private async drainWakeups(sessionId: string): Promise<void> {
		const entry = this.host.registry.get(sessionId);
		if (!entry || entry.wakeupSuppressed || entry.readOnly) {
			this.clearWakeupRetry(sessionId);
			this.coordination.forget(sessionId);
			return;
		}
		for (
			let pending = this.coordination.peekWakeup(sessionId);
			pending;
			pending = this.coordination.peekWakeup(sessionId)
		) {
			try {
				if (entry.sessionKind === "subagent") {
					await this.send(sessionId, entry.parentSessionId ?? "", pending.text, "followUp", "parent");
				} else if (this.host.sessionEngine) {
					if (this.host.recovery?.isRecovering(sessionId)) {
						throw new Error("Wait for answer recovery to finish or stop it before sending a wakeup");
					}
					await this.host.flushPendingReload?.(sessionId);
					const current = this.host.registry.get(sessionId);
					if (!current || current !== entry || current.wakeupSuppressed || current.readOnly) {
						this.clearWakeupRetry(sessionId);
						this.coordination.forget(sessionId);
						return;
					}
					await this.dispatchCustomWakeup(sessionId, entry.session, pending);
				} else {
					await this.prompt(sessionId, pending.text, "followUp");
				}
			} catch (error) {
				if (!(error instanceof Error && error.message.includes(QUEUE_FULL_MESSAGE))) {
					log.info("child completion wakeup deferred", sessionId, { reason: redactReason(error) });
				}
				const current = this.host.registry.get(sessionId);
				if (current && !current.wakeupSuppressed && !current.readOnly && !current.session.isStreaming) {
					this.scheduleIdleWakeupRetry(sessionId);
				}
				return;
			}
			this.coordination.removeWakeup(sessionId, pending.key);
			this.clearWakeupRetry(sessionId);
		}
		this.clearWakeupRetry(sessionId);
	}

	forget(sessionId: string): void {
		this.clearWakeupRetry(sessionId);
		this.batchBarrier.forgetSession(sessionId);
		this.coordination.forget(sessionId);
	}

	private async dispatchCustomWakeup(
		sessionId: string,
		session: RegisteredSession["session"],
		pending: { key: string; text: string; details: ChildWakeupDetails },
	): Promise<void> {
		const engine = this.host.sessionEngine;
		if (!engine) return;
		const msg = {
			customType: CHILD_WAKEUP_CUSTOM_TYPE,
			display: false as const,
			content: pending.text,
			details: pending.details,
		};
		const opts = { triggerTurn: true as const, deliverAs: "followUp" as const };
		if (typeof session.subscribe !== "function" || session.isStreaming) {
			await engine.sendCustomMessage(session, msg, opts);
			return;
		}
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			let unsub: (() => void) | undefined;
			const done = (fn: () => void) => {
				if (settled) return;
				settled = true;
				unsub?.();
				fn();
			};
			unsub = session.subscribe((ev) => {
				if (ev.type === "agent_start") done(resolve);
			});
			Promise.resolve()
				.then(() => engine.sendCustomMessage(session, msg, opts))
				.then(
					() => done(resolve),
					(err) => {
						if (!settled) return done(() => reject(err));
						log.info("child wakeup run ended with error", sessionId, {
							key: pending.key,
							reason: redactReason(err),
						});
					},
				);
		});
	}

	private clearWakeupRetry(sessionId: string): void {
		const timer = this.wakeupRetryTimers.get(sessionId);
		if (timer) {
			clearTimeout(timer);
			this.wakeupRetryTimers.delete(sessionId);
		}
		this.wakeupRetryCounts.delete(sessionId);
	}

	private scheduleIdleWakeupRetry(sessionId: string): void {
		if (this.wakeupRetryTimers.has(sessionId)) return;
		const attempt = this.wakeupRetryCounts.get(sessionId) ?? 0;
		const delay = this.retryDelays[attempt];
		if (delay === undefined) return;
		this.wakeupRetryCounts.set(sessionId, attempt + 1);
		const timer = setTimeout(() => {
			this.wakeupRetryTimers.delete(sessionId);
			void this.flushWakeups(sessionId);
		}, delay);
		timer.unref?.();
		this.wakeupRetryTimers.set(sessionId, timer);
	}

	private requireChild(sessionId: string, parentSessionId: string) {
		const entry = this.requireLiveChild(sessionId);
		if (entry.parentSessionId !== parentSessionId)
			throw new Error("Parent session does not own this child session");
		if (this.host.registry.get(parentSessionId)?.readOnly) throw new Error("Parent session is read-only");
		return entry;
	}

	private requireLiveChild(sessionId: string) {
		const entry = this.host.requireSession(sessionId);
		if (entry.sessionKind !== "subagent" || !entry.parentSessionId || !entry.runId)
			throw new Error("Session is not an active pi-bots child session");
		if (entry.wakeupSuppressed) throw new Error("Child session is stopped");
		if (entry.readOnly) throw new Error("Session is read-only (subagent transcript)");
		return entry;
	}
}
