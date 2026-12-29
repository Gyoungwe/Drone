import type {
	SessionEvent,
	AskRequest as SharedAskRequest,
	PermissionRequest as SharedPermissionRequest,
	PermissionResolved as SharedPermissionResolved,
} from "@drone/shared";
import { extractTodos, newPromptIds, TODO_TOOL_NAME } from "@drone/shared";
import type { BackendServices } from "../create-backend";
import { getAgentDir } from "../session-engine/sdk";
import { attachActivityToTrace, SessionActivityTracker } from "./activity-classifier";
import {
	capabilityStep,
	childSnapshot,
	modelErrorStep,
	panelSnapshot,
	recallSteps,
	toolStep,
} from "./conversation-trace";
import {
	subscribeApprovalAndAskBridgeEvents,
	subscribeHostBusUiEvents,
	subscribeScheduleBridgeEvents,
} from "./events-bridge-dispatch";
import {
	makeTraceEvent,
	mapSharedComputeJob,
	routeHintStep,
	SessionHeartbeatTracker,
	type BridgeTraceEvent as TraceEvent,
} from "./events-bridge-heartbeat";
import { persistTurnTiming, TurnTimingTracker } from "./events-bridge-timing";
import { KnowledgeActivityBridge } from "./knowledge-activity-bridge";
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
import { resolveLiveSessionCwd, TurnInlineImagesTracker } from "./turn-inline-images";
import type {
	AskRequest,
	DroneEvent,
	PermissionDecision,
	PermissionRequest,
	ProcessTraceStep,
	SubagentHandoffSnapshot,
} from "./types";

export { mapSharedComputeJob };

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

function mapResolvedDecision(res: SharedPermissionResolved): PermissionDecision {
	if (!res.answered || res.answer === "deny") return "deny";
	if (res.answer === "allowAlways") return "always";
	return res.answer === "allowSession" ? "session" : "once";
}

export function mapPermissionRequest(req: SharedPermissionRequest): PermissionRequest {
	return {
		requestId: req.id,
		sessionId: req.sessionId,
		action: req.kind ?? "tool",
		subject: req.title,
		risk: req.kind === "command" || req.sessionOnly === true ? "high" : "medium",
		sessionOnly: req.sessionOnly,
		explicit: req.explicit,
		sessionScope: req.sessionScope,
		notes: typeof req.message === "string" ? req.message : undefined,
	};
}

interface SessionTraceState {
	readonly toolArgsBySession: Map<string, Map<string, unknown>>;
	readonly thinking: ThinkingTraceState;
	readonly subagents: SubagentSnapshotTracker;
	readonly timing: TurnTimingTracker;
	readonly heartbeat: SessionHeartbeatTracker;
	readonly deliverables: TurnDeliverablesTracker;
	readonly inlineImages: TurnInlineImagesTracker;
}

function createSessionTraceState(agentDir?: string): SessionTraceState {
	return {
		toolArgsBySession: new Map(),
		thinking: createThinkingTraceState(),
		subagents: new SubagentSnapshotTracker(),
		timing: new TurnTimingTracker(),
		heartbeat: new SessionHeartbeatTracker(agentDir ? { agentDir } : undefined),
		deliverables: new TurnDeliverablesTracker(),
		inlineImages: new TurnInlineImagesTracker(),
	};
}

function clearSessionTraceState(state: SessionTraceState, sessionId: string): void {
	state.toolArgsBySession.delete(sessionId);
	clearThinkingTraceState(state.thinking, sessionId);
	state.timing.clear(sessionId);
	state.heartbeat.clear(sessionId);
	state.deliverables.clear(sessionId);
	state.inlineImages.clear(sessionId);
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
	agentDir?: string,
	cwd?: string,
): ProcessTraceStep | null {
	const routeStep = routeHintStep(message, agentDir, cwd);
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
	agentDir?: string,
	cwd?: string,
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
		const step = mapMessageEnd(sessionId, messageId, blockId, event.message, state, agentDir, cwd);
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

function emitTurnSideEffects(
	sessionId: string,
	event: SessionEvent,
	mapped: TraceEvent | null,
	id: string,
	cachedToolArgs: unknown,
	cwd: string | undefined,
	state: SessionTraceState,
	knowledgeActivity: KnowledgeActivityBridge,
	emit: (event: DroneEvent) => void,
) {
	if (event.type === "tool_execution_end" && event.toolName === TODO_TOOL_NAME && !event.isError) {
		const todos = extractTodos((event.result as { details?: unknown } | null | undefined)?.details);
		if (todos !== null)
			emit({ type: "stream_delta", sessionId, messageId: id, delta: "", ...streamClock(event), todos });
	}
	const knowledgeEvent = knowledgeActivity.observe(event, cachedToolArgs, cwd);
	if (knowledgeEvent) emit(knowledgeEvent);
	const deliverableEvent = state.deliverables.observe(sessionId, event, mapped, id);
	if (deliverableEvent) emit({ ...deliverableEvent, ...streamClock(event) });
	const imageEvent = state.inlineImages.observe(sessionId, event, cachedToolArgs, id, cwd);
	if (imageEvent) emit({ ...imageEvent, ...streamClock(event) });
}

function subscribeSessionEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	messageIds: Map<string, string>,
	unsubs: Array<() => void>,
	activityTracker: SessionActivityTracker,
	agentDir?: string,
) {
	const blocks = new Map<string, number>();
	const active = new Set<string>();
	const state = createSessionTraceState(agentDir);
	const knowledgeActivity = new KnowledgeActivityBridge();
	if (!backend.sessions?.onEvent) return;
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
			if (
				event.type === "tool_execution_start" ||
				event.type === "agent_end" ||
				isTerminal ||
				(event.type === "message_end" && event.message.role === "assistant")
			) {
				const finalized = finalizeDanglingThinking(state.thinking, sessionId);
				if (finalized.length > 0)
					emit({ ...makeTraceEvent(sessionId, id, finalized), ...streamClock(event) });
			}
			const cwd = resolveLiveSessionCwd(backend.sessions, sessionId);
			const cachedToolArgs =
				event.type === "tool_execution_end"
					? state.toolArgsBySession.get(sessionId)?.get(event.toolCallId)
					: undefined;
			const rawMapped: TraceEvent | null = isTerminal
				? state.inlineImages.attachTerminal(state.deliverables.terminalDelta(sessionId, id), sessionId, cwd)
				: mapSessionEvent(sessionId, event, id, blockId, state, getAgentDir(), cwd);
			const mapped = attachActivityToTrace(activityTracker, sessionId, event, rawMapped, isTerminal);
			persistTurnTiming(backend.sessions, sessionId, state.timing.observe(sessionId, event));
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
			emitTurnSideEffects(sessionId, event, mapped, id, cachedToolArgs, cwd, state, knowledgeActivity, emit);
		}),
	);
}

/** Bridges `BackendServices` event streams into `DroneEvent` and returns an idempotent cleanup callback. */
export function bridgeBackendEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	messageIds = new Map<string, string>(),
	activityTracker = new SessionActivityTracker(),
	agentDir?: string,
): () => void {
	const unsubs: Array<() => void> = [];
	subscribeSessionEvents(backend, emit, messageIds, unsubs, activityTracker, agentDir);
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
	subscribeApprovalAndAskBridgeEvents(backend, emit, activityTracker, unsubs, {
		mapAskRequest,
		mapPermissionRequest,
		mapResolvedDecision,
	});
	if (backend.computeAdapter?.onJobUpdated)
		unsubs.push(
			backend.computeAdapter.onJobUpdated((job) =>
				emit({ type: "job_updated", job: mapSharedComputeJob(job) }),
			),
		);
	if (backend.onRemoteBindingUpdated) unsubs.push(backend.onRemoteBindingUpdated((event) => emit(event)));
	subscribeScheduleBridgeEvents(backend, emit, unsubs);
	subscribeHostBusUiEvents(emit, unsubs);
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
