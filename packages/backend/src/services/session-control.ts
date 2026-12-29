import type {
	ContextBreakdown,
	ContextSegmentText,
	ContextUsageInfo,
	ImageInput,
	PendingQueueItem,
	PromptReceipt,
	QueueActionInput,
	QueueActionResult,
	SessionEvent,
	SessionStats,
} from "@drone/shared";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { createLogger } from "../log";
import { projectActiveRuntime, runClock } from "../nsh-host/run-clock";
import { ContextBreakdownReader } from "../session/context-breakdown";
import { inboxFor } from "../session/durable-inbox";
import type { ModelWaitMonitor } from "../session/model-wait";
import { isLocalSlashCommand, type PendingQueueCoordinator } from "../session/pending-queue";
import type { EventRateTracker } from "../session/rates";
import type { SessionRecovery } from "../session/recovery";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import { normalizeAntigravityProviderId } from "../session-engine/antigravity-cli-login";
import type { ModelRuntime, SessionEngine } from "../session-engine/engine";
import type { AgentSession } from "../session-engine/sdk";
import { LiveChildSessionControl } from "./live-child-session-control";
import { type AbortSessionResult, abortRegisteredSession } from "./session-control-abort";

const log = createLogger("backend");

export interface SessionControlHost {
	readonly sessionEngine: SessionEngine;
	readonly recovery: SessionRecovery;
	readonly modelWait: ModelWaitMonitor;
	readonly eventRates: EventRateTracker;
	readonly registry: SessionRegistry;
	readonly approvals?: { cancelSession(sessionId: string): number };
	readonly pendingQueue?: PendingQueueCoordinator<AgentSession>;
	getModelRuntime(): Promise<ModelRuntime>;
	requireSession(id: string): RegisteredSession;
	emitEvent(sessionId: string, event: SessionEvent): void;
	flushPendingReload?(sessionId: string): Promise<boolean>;
	log: { info: (message: string, ...args: unknown[]) => void };
}

export class SessionControlService {
	private readonly breakdowns: ContextBreakdownReader;
	private readonly liveChildren: LiveChildSessionControl;
	constructor(private readonly host: SessionControlHost) {
		this.breakdowns = new ContextBreakdownReader();
		this.liveChildren = new LiveChildSessionControl(host, (sessionId, text, mode, images, requestId) =>
			this.prompt(sessionId, text, images, requestId, true, mode),
		);
	}
	private readonly commands = new Map<string, Set<AbortController>>();

	async command(sessionId: string, name: string, args = ""): Promise<PromptReceipt> {
		const entry = this.host.requireSession(sessionId);
		this.assertMainSession(entry);
		const controller = new AbortController();
		const signal = AbortSignal.any([this.host.registry.signalFor(entry), controller.signal]);
		const assertCurrent = () => {
			signal.throwIfAborted();
			if (this.host.registry.get(sessionId) !== entry)
				throw new Error("Session changed during command execution");
			if (entry.readOnly) throw new Error("Session is read-only (subagent transcript)");
			if (this.host.recovery.isRecovering(sessionId))
				throw new Error("Wait for answer recovery to finish or stop it before sending a command");
		};
		let pending = this.commands.get(sessionId);
		if (!pending) {
			pending = new Set();
			this.commands.set(sessionId, pending);
		}
		pending.add(controller);
		try {
			await this.host.sessionEngine.command(entry.session, name, args, signal, assertCurrent);
			return { kind: "command" };
		} finally {
			pending.delete(controller);
			if (!pending.size) this.commands.delete(sessionId);
		}
	}

	async prompt(
		sessionId: string,
		text: string,
		images?: ImageInput[],
		requestId?: string,
		childWrite = false,
		childMode: "steer" | "followUp" = "followUp",
	): Promise<PromptReceipt> {
		const entry = this.host.requireSession(sessionId);
		if (entry.sessionKind === "subagent" && !childWrite)
			throw new Error("Use sendSubagentMessage with the parent session id to control a pi-bots child");
		if (!childWrite) entry.wakeupSuppressed = false;
		if (entry.readOnly) throw new Error("Session is read-only (subagent transcript)");
		if (this.host.recovery.isRecovering(sessionId))
			throw new Error("Wait for answer recovery to finish or stop it before sending a new task");
		await this.host.flushPendingReload?.(sessionId);
		log.info("prompt", sessionId, {
			text: text.slice(0, 120),
			images: images?.length ?? 0,
		});
		// Classify local/extension slash commands here since renderer cannot see extension commands.
		const isLocalCommand = isLocalSlashCommand(
			text,
			(name) => !!entry.session.extensionRunner.getCommand(name),
		);
		let receipt: PromptReceipt = isLocalCommand
			? { kind: "command" }
			: entry.session.isStreaming
				? { kind: "queued" }
				: { kind: "agent" };
		// 3 条排队上限（仅针对进入模型队列的流式提交，本地斜杠命令不占名额）
		const queuedItem =
			receipt.kind === "queued" && this.host.pendingQueue
				? this.host.pendingQueue.enqueue(sessionId, { text, images })
				: undefined;
		const sessionFile = entry.session.sessionFile;
		const acceptedQueued = receipt.kind === "queued";
		const inboxState = this.acceptInboxIfNeeded(
			sessionId,
			sessionFile,
			text,
			requestId,
			acceptedQueued,
			isLocalCommand,
			!!images?.length,
		);
		if (inboxState === "duplicate") {
			if (queuedItem) this.host.pendingQueue?.rollback(sessionId, queuedItem.id);
			return receipt;
		}
		try {
			receipt = await this.dispatchPromptPreflight(
				entry,
				sessionId,
				text,
				images,
				receipt,
				queuedItem,
				childMode,
			);
		} catch (error) {
			if (queuedItem) this.host.pendingQueue?.rollback(sessionId, queuedItem.id);
			if (inboxState === "accepted" && sessionFile) {
				try {
					inboxFor(sessionFile).rollback(text, requestId, acceptedQueued);
				} catch (rollbackError) {
					log.info("durable inbox rollback failed", sessionId, { error: String(rollbackError) });
				}
			}
			throw error;
		}
		return receipt;
	}

	sendChildMessage = (...args: Parameters<LiveChildSessionControl["send"]>) =>
		this.liveChildren.send(...args);
	startChildSession = (sessionId: string, parentSessionId: string, text: string) =>
		this.liveChildren.start(sessionId, parentSessionId, async () => {
			await this.prompt(sessionId, text, undefined, undefined, true, "followUp");
		});
	enqueueParentWakeup = (...args: Parameters<LiveChildSessionControl["enqueueWakeup"]>) =>
		this.liveChildren.enqueueWakeup(...args);
	registerBatchMember = (...args: Parameters<LiveChildSessionControl["registerBatchMember"]>) =>
		this.liveChildren.registerBatchMember(...args);
	recordRunHeartbeat = (runId: string) => this.liveChildren.recordRunHeartbeat(runId);
	flushParentWakeups = (...args: Parameters<LiveChildSessionControl["flushWakeups"]>) =>
		this.liveChildren.flushWakeups(...args);

	private acceptInboxIfNeeded(
		sessionId: string,
		sessionFile: string | undefined,
		text: string,
		requestId: string | undefined,
		acceptedQueued: boolean,
		isLocalCommand: boolean,
		hasImages: boolean,
	): "accepted" | "duplicate" | "skipped" {
		if (!sessionFile || isLocalCommand || hasImages || (!acceptedQueued && !requestId)) return "skipped";
		try {
			if (!inboxFor(sessionFile).accept(text, requestId, acceptedQueued)) {
				log.info("duplicate prompt ignored", sessionId, { requestId });
				return "duplicate";
			}
			return "accepted";
		} catch (error) {
			log.info("durable inbox unavailable", sessionId, { error: String(error) });
			return "skipped";
		}
	}

	private async dispatchPromptPreflight(
		entry: RegisteredSession,
		sessionId: string,
		text: string,
		images: ImageInput[] | undefined,
		initialReceipt: PromptReceipt,
		queuedItem: PendingQueueItem | undefined,
		streamingBehavior: "steer" | "followUp",
	): Promise<PromptReceipt> {
		let receipt = initialReceipt;
		const sessionFile = entry.session.sessionFile;
		await new Promise<void>((resolve, reject) => {
			this.host.sessionEngine
				.prompt(entry.session, text, {
					streamingBehavior,
					images: images?.map((image) => ({
						type: "image" as const,
						data: image.data,
						mimeType: image.mimeType,
					})),
					preflightResult: (disposition) => {
						if (disposition !== "queued" && queuedItem) {
							this.host.pendingQueue?.rollback(sessionId, queuedItem.id);
						}
						if (disposition !== "queued" && receipt.kind === "queued" && sessionFile) {
							inboxFor(sessionFile).sync([
								...entry.session.getSteeringMessages(),
								...entry.session.getFollowUpMessages(),
							]);
						}
						receipt = {
							kind: disposition === "handled" ? "command" : disposition === "queued" ? "queued" : "agent",
						};
						resolve();
					},
				})
				.then(
					() => resolve(),
					(err) => reject(err),
				);
		});
		return receipt;
	}

	async retry(sessionId: string, requestId: string, expectedUserTimestamp?: number): Promise<PromptReceipt> {
		const entry = this.host.requireSession(sessionId);
		this.assertMainSession(entry);
		if (entry.readOnly) throw new Error("Session is read-only (subagent transcript)");
		return this.host.recovery.retry(entry.session, requestId, expectedUserTimestamp);
	}

	async abort(sessionId: string, parentSessionId?: string): Promise<AbortSessionResult> {
		const entry = this.host.registry.get(sessionId);
		if (entry?.sessionKind !== "subagent") return abortRegisteredSession(this.host, this.commands, sessionId);
		let result: AbortSessionResult = { ok: true };
		await this.liveChildren.stop(sessionId, parentSessionId ?? "", async () => {
			result = await abortRegisteredSession(this.host, this.commands, sessionId);
		});
		return result;
	}

	forgetSession = (id: string) => {
		runClock(this.host.eventRates).clear(id);
		this.liveChildren.forget(id);
	};

	/** Check that a session is writable (registry 直查，无磁盘 IO). */
	checkSessionWritable(sessionId: string): "ok" | "not_found" | "read_only" {
		const entry = this.host.registry.get(sessionId);
		if (!entry) return "not_found";
		if (entry.readOnly) return "read_only";
		return "ok";
	}

	/** 清空运行中排队消息（steer+followUp 都清），返回被清内容；无会话返回空 */
	async clearQueue(sessionId: string): Promise<{ steering: string[]; followUp: string[] }> {
		const entry = this.host.registry.get(sessionId);
		if (!entry) return { steering: [], followUp: [] };
		const clear = async () => {
			log.info("clearQueue", sessionId);
			if (this.host.pendingQueue) return this.host.pendingQueue.clear(entry.session);
			return this.host.sessionEngine.clearQueue(entry.session);
		};
		return entry.sessionKind === "subagent" ? this.liveChildren.operate(sessionId, clear) : clear();
	}

	/** 当前排队的 followUp 消息文本；无会话返回空 */
	async getFollowUpMessages(sessionId: string): Promise<string[]> {
		const entry = this.host.registry.get(sessionId);
		if (!entry) return [];
		return [...entry.session.getFollowUpMessages()];
	}

	/** 当前结构化待发送队列（含 steer + followUp，附件仅计数摘要）；无会话返回空 */
	async getPendingQueue(sessionId: string): Promise<PendingQueueItem[]> {
		const entry = this.host.registry.get(sessionId);
		if (!entry) return [];
		return this.host.pendingQueue ? this.host.pendingQueue.list(sessionId, entry.session) : [];
	}

	/** 对单条待发送消息执行操作：takeBack / delete / steer / unsteer */
	async queueAction(input: QueueActionInput): Promise<QueueActionResult> {
		const entry = this.host.registry.get(input.sessionId);
		if (!entry) return { ok: false, reason: "Session not found", pending: [] };
		if (entry.readOnly) {
			return {
				ok: false,
				reason: "Session is read-only",
				pending: this.host.pendingQueue?.list(input.sessionId, entry.session) ?? [],
			};
		}
		if (!this.host.pendingQueue) return { ok: false, reason: "Pending queue unavailable", pending: [] };
		log.info("queueAction", input.sessionId, { itemId: input.itemId, action: input.action });
		const queue = this.host.pendingQueue;
		const apply = () => queue.applyAction(entry.session, input);
		return entry.sessionKind === "subagent" ? this.liveChildren.operate(input.sessionId, apply) : apply();
	}

	async setModel(sessionId: string, provider: string, modelId: string): Promise<void> {
		const entry = this.host.requireSession(sessionId);
		this.assertMainSession(entry);
		if (entry.readOnly) throw new Error("Session is read-only (subagent transcript)");
		const runtime = await this.host.getModelRuntime();
		const canonicalProvider = normalizeAntigravityProviderId(provider);
		const model = runtime.getModel(canonicalProvider, modelId);
		if (!model) throw new Error(`Model not found: ${canonicalProvider}/${modelId}`);
		const previous = entry.session.model;
		await this.host.sessionEngine.setModel(entry.session, model);
		if (previous?.provider !== model.provider || previous.id !== model.id) {
			this.host.emitEvent(sessionId, {
				type: "model_select",
				model: { id: model.id, provider: model.provider },
				source: "set",
			});
		}
	}

	async setThinkingLevel(sessionId: string, level: string): Promise<void> {
		const entry = this.host.requireSession(sessionId);
		this.assertMainSession(entry);
		if (entry.readOnly) throw new Error("Session is read-only (subagent transcript)");
		this.host.sessionEngine.setThinkingLevel(entry.session, level as ThinkingLevel);
	}

	async compact(sessionId: string, customInstructions?: string): Promise<void> {
		const entry = this.host.requireSession(sessionId);
		this.assertMainSession(entry);
		if (entry.readOnly) throw new Error("Cannot compact a read-only subagent transcript");
		log.info("compact", sessionId);
		await this.host.sessionEngine.compact(entry.session, customInstructions);
	}

	private assertMainSession(entry: RegisteredSession): void {
		if (entry.sessionKind === "subagent")
			throw new Error("Use the subagent session controls for this child session");
	}

	async getStats(sessionId: string): Promise<SessionStats> {
		const entry = this.host.requireSession(sessionId);
		const stats = entry.session.getSessionStats();
		return {
			inputTokens: stats.tokens.input,
			outputTokens: stats.tokens.output,
			cacheReadTokens: stats.tokens.cacheRead,
			cacheWriteTokens: stats.tokens.cacheWrite,
			totalTokens: stats.tokens.total,
			requests: stats.assistantMessages,
			scope: "sdk-session",
			cost: stats.cost,
		};
	}

	/** 每会话事件速率快照（最近 60s），顺带回收已结束会话的残留条目。 */
	getEventRates(): Map<string, { window60s: number[]; lastEventAt: number }> {
		this.host.eventRates.prune((id) => this.host.registry.has(id));
		return this.host.eventRates.snapshot();
	}

	/** 全部活跃会话的运行态快照（只读观察者用）。 */
	listActiveSessionRuntime() {
		return projectActiveRuntime(this.host.eventRates, this.host.registry.list());
	}

	/** 当前模型上下文使用情况；刚压缩后 tokens 未知（null），会话无模型时 percent 为 null */
	async getContextUsage(sessionId: string): Promise<ContextUsageInfo | null> {
		const entry = this.host.requireSession(sessionId);
		const usage = entry.session.getContextUsage();
		if (!usage) return null;
		return {
			tokens: usage.tokens,
			contextWindow: usage.contextWindow,
			percent: usage.percent,
		};
	}

	/** 只读：上下文分项构成（T734），分项为估算，有真实用量时按真实总量校准 */
	async getContextBreakdown(sessionId: string): Promise<ContextBreakdown> {
		return this.breakdowns.breakdown(this.host.requireSession(sessionId).session);
	}

	/** 只读：一段上下文的原文（已脱敏；不受信任项目的记忆不给原文） */
	async getContextSegment(sessionId: string, segmentId: string): Promise<ContextSegmentText> {
		return this.breakdowns.segment(this.host.requireSession(sessionId).session, segmentId);
	}
}
