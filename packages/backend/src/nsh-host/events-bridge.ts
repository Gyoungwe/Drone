import type {
	SessionEvent,
	AskRequest as SharedAskRequest,
	ComputeJob as SharedComputeJob,
	PermissionRequest as SharedPermissionRequest,
} from "@drone/shared";
import { extractTodos, newPromptIds, TODO_TOOL_NAME } from "@drone/shared";
import type { BackendServices } from "../create-backend";
import {
	capabilityStep,
	childSnapshot,
	modelErrorStep,
	panelSnapshot,
	recallSteps,
	toolStep,
} from "./conversation-trace";
import {
	makeTraceEvent,
	routeHintStep,
	SessionHeartbeatTracker,
	type BridgeTraceEvent as TraceEvent,
} from "./events-bridge-heartbeat";
import { persistTurnTiming, TurnTimingTracker } from "./events-bridge-timing";
import { streamClock } from "./run-clock";
import { buildLifecycleSnapshot, SubagentSnapshotTracker } from "./subagent-snapshot";
import {
	clearThinkingTraceState,
	createThinkingTraceState,
	finalizeDanglingThinking,
	formatReasoningFallbackDetail,
	messageHasThinkingBlock,
	readReasoningTokens,
	type ThinkingTraceState,
	updateThinkingStep,
} from "./trace-detail";
import { TurnDeliverablesTracker } from "./turn-deliverables";
import type {
	AskRequest,
	ComputeJob,
	DroneEvent,
	PermissionRequest,
	ProcessTraceStep,
	SubagentHandoffSnapshot,
} from "./types";

export function mapAskRequest(req: SharedAskRequest): AskRequest {
	return {
		requestId: req.id,
		sessionId: req.sessionId,
		title: req.title ?? req.questions[0]?.prompt ?? "Question",
		questions: req.questions.map((q) => ({
			id: q.id,
			prompt: q.prompt,
			options: q.options.map((opt) => opt.label),
			multiSelect: q.type === "multi",
		})),
	};
}

export function mapPermissionRequest(req: SharedPermissionRequest): PermissionRequest {
	return {
		requestId: req.id,
		sessionId: req.sessionId,
		action: req.kind ?? "tool",
		subject: req.title,
		risk: req.kind === "command" ? "high" : "medium",
		sessionOnly: req.sessionOnly,
		explicit: req.explicit,
		sessionScope: req.sessionScope,
		notes: typeof req.message === "string" ? req.message : undefined,
	};
}

function mapJobState(state: string): ComputeJob["state"] {
	if (state === "queued" || state === "pending") return "queued";
	if (state === "running") return "running";
	if (state === "succeeded" || state === "completed") return "succeeded";
	if (state === "cancelled" || state === "canceled") return "cancelled";
	return "failed";
}

export function mapSharedComputeJob(job: SharedComputeJob): ComputeJob {
	const elapsedSec = job.startedAt
		? Math.max(
				0,
				Math.floor(
					((job.finishedAt ? Date.parse(job.finishedAt) : Date.now()) - Date.parse(job.startedAt)) / 1000,
				),
			)
		: 0;
	const progress = job.progress;
	return {
		id: job.id,
		hostId: job.hostId,
		sessionId: job.sessionId,
		...(job.projectDir ? { projectDir: job.projectDir } : {}),
		started: job.startedAt ? Date.parse(job.startedAt) : undefined,
		finished: job.finishedAt ? Date.parse(job.finishedAt) : undefined,
		exitCode: job.exitCode,
		name: job.label ?? job.id,
		state: mapJobState(String(job.state)),
		progress: progress?.totalTasks
			? Math.round((100 * (progress.completedTasks ?? 0)) / progress.totalTasks)
			: job.state === "succeeded"
				? 100
				: 0,
		elapsed: elapsedSec > 0 ? `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s` : "0s",
		logSnippet: job.publicSummary,
	};
}

interface SessionTraceState {
	readonly toolArgsBySession: Map<string, Map<string, unknown>>;
	readonly thinking: ThinkingTraceState;
	readonly subagents: SubagentSnapshotTracker;
	readonly timing: TurnTimingTracker;
	readonly heartbeat: SessionHeartbeatTracker;
	readonly deliverables: TurnDeliverablesTracker;
}

function createSessionTraceState(): SessionTraceState {
	return {
		toolArgsBySession: new Map(),
		thinking: createThinkingTraceState(),
		subagents: new SubagentSnapshotTracker(),
		timing: new TurnTimingTracker(),
		heartbeat: new SessionHeartbeatTracker(),
		deliverables: new TurnDeliverablesTracker(),
	};
}

function clearSessionTraceState(state: SessionTraceState, sessionId: string): void {
	state.toolArgsBySession.delete(sessionId);
	clearThinkingTraceState(state.thinking, sessionId);
	state.timing.clear(sessionId);
	state.heartbeat.clear(sessionId);
	state.deliverables.clear(sessionId);
}

function mapThinkingUpdate(
	sessionId: string,
	messageId: string,
	blockId: number,
	delta: Extract<SessionEvent, { type: "message_update" }>["assistantMessageEvent"],
	state: SessionTraceState,
): ProcessTraceStep | null {
	if (delta.type !== "thinking_start" && delta.type !== "thinking_delta" && delta.type !== "thinking_end") {
		return null;
	}
	const rawIdx = (delta as { contentIndex?: unknown }).contentIndex;
	const idx = typeof rawIdx === "number" && Number.isFinite(rawIdx) ? rawIdx : 0;
	const stepId = `think-${messageId}-${idx}-${blockId}`;
	return updateThinkingStep(state.thinking, sessionId, stepId, delta);
}

function mapMessageEnd(
	sessionId: string,
	messageId: string,
	blockId: number,
	message: Extract<SessionEvent, { type: "message_end" }>["message"],
	state: SessionTraceState,
): ProcessTraceStep | null {
	const routeStep = routeHintStep(message);
	if (routeStep) return routeStep;
	if (message.role === "assistant" && message.stopReason === "error")
		return modelErrorStep(message.errorMessage);
	if (
		message.role === "assistant" &&
		!state.thinking.hasBlock.has(sessionId) &&
		!messageHasThinkingBlock(message)
	) {
		const reasoning = readReasoningTokens(message);
		if (reasoning > 0)
			return {
				id: `think-usage-${messageId}-${blockId}`,
				kind: "thinking",
				label: "深度思考",
				status: "done",
				detail: formatReasoningFallbackDetail(reasoning),
			};
	}
	return null;
}

function mapToolExecution(
	sessionId: string,
	event: Extract<SessionEvent, { type: "tool_execution_start" | "tool_execution_end" }>,
	state: SessionTraceState,
): ProcessTraceStep {
	if (event.type === "tool_execution_start") {
		const argsMap = state.toolArgsBySession.get(sessionId) ?? new Map<string, unknown>();
		state.toolArgsBySession.set(sessionId, argsMap);
		argsMap.set(event.toolCallId, event.args);
		return toolStep(event.toolCallId, event.toolName, "running", undefined, event.args);
	}
	const argsMap = state.toolArgsBySession.get(sessionId);
	const cachedArgs = argsMap?.get(event.toolCallId);
	argsMap?.delete(event.toolCallId);
	const details = (event.result as { details?: unknown })?.details;
	return toolStep(event.toolCallId, event.toolName, event.isError ? "error" : "done", details, cachedArgs);
}

function mapSessionEvent(
	sessionId: string,
	event: SessionEvent,
	messageId: string,
	blockId: number,
	state: SessionTraceState,
): TraceEvent | null {
	const trace = (steps: ProcessTraceStep[], handoff?: SubagentHandoffSnapshot): TraceEvent =>
		makeTraceEvent(sessionId, messageId, steps, handoff);
	if (event.type === "entry_appended") {
		const step = capabilityStep(event.entry);
		return step ? trace([step]) : null;
	}
	if (event.type === "context_evaporated") return { type: event.type, sessionId, count: event.count };
	if (event.type === "context_recall") {
		const steps = recallSteps(event.recall);
		return steps.length ? trace(steps) : null;
	}
	if (event.type === "subagent_lifecycle") {
		const base = childSnapshot(
			event.childSessionId,
			event.botName,
			event.lifecycleState,
			event.summary || event.needsInputReason,
		);
		return trace([], state.subagents.upsert(sessionId, buildLifecycleSnapshot(event, base)));
	}
	if (event.type === "subagent_run") {
		const rawChild = panelSnapshot(event.run);
		return rawChild ? trace([], state.subagents.upsert(sessionId, rawChild)) : null;
	}
	if (event.type === "message_end") {
		const step = mapMessageEnd(sessionId, messageId, blockId, event.message, state);
		return step ? trace([step]) : null;
	}
	if (event.type === "message_update") {
		const thinkingStep = mapThinkingUpdate(sessionId, messageId, blockId, event.assistantMessageEvent, state);
		if (thinkingStep) return trace([thinkingStep]);
		if (event.assistantMessageEvent.type === "text_delta")
			return { type: "stream_delta", sessionId, messageId, delta: event.assistantMessageEvent.delta };
	}
	const hb = state.heartbeat.mapEvent(sessionId, messageId, event, state.toolArgsBySession.get(sessionId));
	if (hb) return hb;
	if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
		if (event.type === "tool_execution_end") state.heartbeat.onToolExecutionEnd(sessionId, event.toolCallId);
		return trace([mapToolExecution(sessionId, event, state)]);
	}
	return null;
}

const ACTIVE_SESSION_EVENTS = new Set([
	"agent_start",
	"turn_start",
	"auto_retry_start",
	"message_update",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
]);

function subscribeSessionEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	messageIds: Map<string, string>,
	unsubs: Array<() => void>,
) {
	const blocks = new Map<string, number>();
	const active = new Set<string>();
	const state = createSessionTraceState();

	if (backend.sessions?.onEvent) {
		unsubs.push(
			backend.sessions.onEvent((sessionId, event) => {
				const isAssistantStart = event.type === "message_start" && event.message.role === "assistant";
				if ((event.type === "agent_start" || isAssistantStart) && !messageIds.has(sessionId))
					messageIds.set(sessionId, newPromptIds().assistantMessageId);
				if (isAssistantStart) {
					blocks.set(sessionId, event.message.timestamp);
					state.thinking.hasBlock.delete(sessionId);
				}
				if (isAssistantStart || ACTIVE_SESSION_EVENTS.has(event.type)) active.add(sessionId);
				const id = messageIds.get(sessionId) ?? `msg_${sessionId}`;
				const blockId = blocks.get(sessionId) ?? 0;
				const willRetry = event.type === "agent_end" && Boolean((event as { willRetry?: boolean }).willRetry);
				const isTerminal =
					(event.type === "agent_end" && !willRetry) ||
					(event.type === "agent_settled" && (messageIds.has(sessionId) || active.has(sessionId)));
				const shouldFinalizeThinking =
					event.type === "tool_execution_start" ||
					event.type === "agent_end" ||
					isTerminal ||
					(event.type === "message_end" && event.message.role === "assistant");
				if (shouldFinalizeThinking) {
					const finalized = finalizeDanglingThinking(state.thinking, sessionId);
					if (finalized.length > 0)
						emit({ ...makeTraceEvent(sessionId, id, finalized), ...streamClock(event) });
				}
				const mapped: TraceEvent | null = isTerminal
					? state.deliverables.terminalDelta(sessionId, id)
					: mapSessionEvent(sessionId, event, id, blockId, state);
				const timing = state.timing.observe(sessionId, event);
				persistTurnTiming(backend.sessions, sessionId, timing);
				if (isTerminal || event.type === "agent_settled") {
					active.delete(sessionId);
					blocks.delete(sessionId);
					clearSessionTraceState(state, sessionId);
				}
				if (mapped?.type === "stream_delta") {
					mapped.messageId = messageIds.get(sessionId) ?? mapped.messageId;
					if (mapped.done) messageIds.delete(sessionId);
				}
				if (mapped) emit({ ...mapped, ...streamClock(event) });
				if (mapped && "handoff" in mapped && mapped.handoff)
					emit({ type: "subagent_handoff", sessionId, ...streamClock(event), handoff: mapped.handoff });
				const childUpdate = state.subagents.applyChildEvent(sessionId, event);
				if (childUpdate)
					emit({
						type: "subagent_handoff",
						sessionId: childUpdate.parentSessionId,
						handoff: childUpdate.snapshot,
					});
				if (event.type === "tool_execution_end" && event.toolName === TODO_TOOL_NAME && !event.isError) {
					const todos = extractTodos((event.result as { details?: unknown } | null | undefined)?.details);
					if (todos !== null)
						emit({ type: "stream_delta", sessionId, messageId: id, delta: "", ...streamClock(event), todos });
				}
				const deliverableEvent = state.deliverables.observe(sessionId, event, mapped, id);
				if (deliverableEvent) emit({ ...deliverableEvent, ...streamClock(event) });
			}),
		);
	}
}

/** Bridges `BackendServices` event streams into `DroneEvent` and returns an idempotent cleanup callback. */
export function bridgeBackendEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	messageIds = new Map<string, string>(),
): () => void {
	const unsubs: Array<() => void> = [];
	subscribeSessionEvents(backend, emit, messageIds, unsubs);
	if (backend.sessions?.onTrustRequest)
		unsubs.push(
			backend.sessions.onTrustRequest((req) =>
				emit({
					type: "permission_request",
					request: {
						requestId: req.id,
						sessionId: "",
						action: "project_trust",
						subject: req.cwd,
						risk: "high",
						notes: "Trust this project permanently?",
					},
				}),
			),
		);
	if (backend.sessions?.onAskRequest)
		unsubs.push(
			backend.sessions.onAskRequest((req) => emit({ type: "ask_request", request: mapAskRequest(req) })),
		);
	if (backend.sessions?.onAskResolved)
		unsubs.push(
			backend.sessions.onAskResolved(({ sessionId, requestId }) =>
				emit({ type: "ask_resolved", sessionId, requestId }),
			),
		);
	if (backend.approvals?.onRequest)
		unsubs.push(
			backend.approvals.onRequest((req) =>
				emit({ type: "permission_request", request: mapPermissionRequest(req) }),
			),
		);
	if (backend.approvals?.onResolved)
		unsubs.push(
			backend.approvals.onResolved((res) => {
				if (!res.answered) emit({ type: "permission_resolved", requestId: res.requestId, decision: "deny" });
			}),
		);
	if (backend.computeAdapter?.onJobUpdated)
		unsubs.push(
			backend.computeAdapter.onJobUpdated((job) =>
				emit({ type: "job_updated", job: mapSharedComputeJob(job) }),
			),
		);
	if (backend.sessions?.onScheduleUpdated) unsubs.push(backend.sessions.onScheduleUpdated(emit));

	return () => {
		for (const unsub of unsubs.splice(0)) {
			try {
				unsub();
			} catch {
				// Ignore teardown errors during shutdown.
			}
		}
	};
}
