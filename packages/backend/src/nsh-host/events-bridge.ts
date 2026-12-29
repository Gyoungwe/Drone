import type { SessionEvent } from "@drone/shared";
import { extractTodos, newPromptIds, TODO_TOOL_NAME } from "@drone/shared";
import type { BackendServices } from "../create-backend";
import { getAgentDir } from "../session-engine/sdk";
import { attachActivityToTrace, SessionActivityTracker } from "./activity-classifier";
import { capabilityStep, childSnapshot, panelSnapshot, recallSteps, toolStep } from "./conversation-trace";
import {
	createAbortedTerminalDelta,
	EventsBridgeAbortGate,
	onSessionAbortStarted,
} from "./events-bridge-abort-gate";
import {
	mapAskRequest,
	mapPermissionRequest,
	mapResolvedDecision,
	subscribeApprovalAndAskBridgeEvents,
	subscribeHostBusUiEvents,
	subscribeScheduleBridgeEvents,
} from "./events-bridge-dispatch";
import {
	makeTraceEvent,
	mapMessageEndStep,
	mapSharedComputeJob,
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
	type ThinkingTraceState,
	updateThinkingStep,
} from "./trace-detail";
import { TurnDeliverablesTracker } from "./turn-deliverables";
import { resolveLiveSessionCwd, TurnInlineImagesTracker } from "./turn-inline-images";
import type { DroneEvent, ProcessTraceStep, SubagentHandoffSnapshot } from "./types";

export { EventsBridgeAbortGate } from "./events-bridge-abort-gate";
export { mapAskRequest, mapPermissionRequest, mapSharedComputeJob };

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
		const step = mapMessageEndStep(
			sessionId,
			messageId,
			blockId,
			event.message,
			state.thinking,
			agentDir,
			cwd,
		);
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

interface SessionBridgeRuntime {
	readonly backend: Partial<BackendServices>;
	readonly emit: (event: DroneEvent) => void;
	readonly messageIds: Map<string, string>;
	readonly activityTracker: SessionActivityTracker;
	readonly abortGate: EventsBridgeAbortGate;
	readonly blocks: Map<string, number>;
	readonly active: Set<string>;
	readonly state: SessionTraceState;
	readonly knowledgeActivity: KnowledgeActivityBridge;
}

function clearRuntimeSession(rt: SessionBridgeRuntime, sessionId: string, dropMessageId = false): void {
	rt.active.delete(sessionId);
	rt.blocks.delete(sessionId);
	clearSessionTraceState(rt.state, sessionId);
	if (dropMessageId) rt.messageIds.delete(sessionId);
}

function handleBridgedSessionEvent(rt: SessionBridgeRuntime, sessionId: string, event: SessionEvent): void {
	if (rt.abortGate.shouldSuppressSessionEvent(sessionId, event.type)) {
		if (event.type === "agent_end" || event.type === "agent_settled")
			clearRuntimeSession(rt, sessionId, true);
		return;
	}
	const isAssistantStart = event.type === "message_start" && event.message.role === "assistant";
	if ((event.type === "agent_start" || isAssistantStart) && !rt.messageIds.has(sessionId))
		rt.messageIds.set(sessionId, newPromptIds().assistantMessageId);
	if (isAssistantStart) {
		rt.blocks.set(sessionId, event.message.timestamp);
		rt.state.thinking.hasBlock.delete(sessionId);
	}
	if (isAssistantStart || ACTIVE_SESSION_EVENTS.has(event.type)) rt.active.add(sessionId);
	const id = rt.messageIds.get(sessionId) ?? `msg_${sessionId}`;
	const willRetry = event.type === "agent_end" && Boolean((event as { willRetry?: boolean }).willRetry);
	const isTerminal =
		(event.type === "agent_end" && !willRetry) ||
		(event.type === "agent_settled" && (rt.messageIds.has(sessionId) || rt.active.has(sessionId)));
	if (
		isTerminal ||
		event.type === "tool_execution_start" ||
		event.type === "agent_end" ||
		(event.type === "message_end" && event.message.role === "assistant")
	) {
		const finalized = finalizeDanglingThinking(rt.state.thinking, sessionId);
		if (finalized.length > 0) rt.emit({ ...makeTraceEvent(sessionId, id, finalized), ...streamClock(event) });
	}
	const cwd = resolveLiveSessionCwd(rt.backend.sessions, sessionId);
	const cachedToolArgs =
		event.type === "tool_execution_end"
			? rt.state.toolArgsBySession.get(sessionId)?.get(event.toolCallId)
			: undefined;
	const rawMapped: TraceEvent | null = isTerminal
		? rt.state.inlineImages.attachTerminal(rt.state.deliverables.terminalDelta(sessionId, id), sessionId, cwd)
		: mapSessionEvent(sessionId, event, id, rt.blocks.get(sessionId) ?? 0, rt.state, getAgentDir(), cwd);
	const mapped = attachActivityToTrace(rt.activityTracker, sessionId, event, rawMapped, isTerminal);
	persistTurnTiming(rt.backend.sessions, sessionId, rt.state.timing.observe(sessionId, event));
	if (isTerminal || event.type === "agent_settled") clearRuntimeSession(rt, sessionId);
	if (mapped?.type === "stream_delta") {
		mapped.messageId = rt.messageIds.get(sessionId) ?? mapped.messageId;
		if (mapped.done) rt.messageIds.delete(sessionId);
	}
	if (mapped) rt.emit({ ...mapped, ...streamClock(event) });
	if (mapped && "handoff" in mapped && mapped.handoff)
		rt.emit({ type: "subagent_handoff", sessionId, ...streamClock(event), handoff: mapped.handoff });
	const childUpdate = rt.state.subagents.applyChildEvent(sessionId, event);
	if (childUpdate)
		rt.emit({
			type: "subagent_handoff",
			sessionId: childUpdate.parentSessionId,
			handoff: childUpdate.snapshot,
		});
	emitTurnSideEffects(
		sessionId,
		event,
		mapped,
		id,
		cachedToolArgs,
		cwd,
		rt.state,
		rt.knowledgeActivity,
		rt.emit,
	);
}

function subscribeSessionEvents(rt: SessionBridgeRuntime, unsubs: Array<() => void>): void {
	unsubs.push(
		onSessionAbortStarted((sessionId) => {
			const { entered } = rt.abortGate.beginAbort(sessionId);
			const id = rt.messageIds.get(sessionId) ?? `msg_${sessionId}`;
			clearRuntimeSession(rt, sessionId, true);
			if (entered) rt.emit(createAbortedTerminalDelta(sessionId, id));
		}),
	);
	if (!rt.backend.sessions?.onEvent) return;
	unsubs.push(
		rt.backend.sessions.onEvent((sessionId, event) => handleBridgedSessionEvent(rt, sessionId, event)),
	);
}

/** Bridges `BackendServices` event streams into `DroneEvent` and returns an idempotent cleanup callback. */
export function bridgeBackendEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	messageIds = new Map<string, string>(),
	activityTracker = new SessionActivityTracker(),
	agentDir?: string,
	abortGate?: EventsBridgeAbortGate,
): () => void {
	const ownedAbortGate = !abortGate;
	const activeAbortGate = abortGate ?? new EventsBridgeAbortGate();
	const unsubs: Array<() => void> = [];
	const gatedEmit = (event: DroneEvent) => {
		if (!activeAbortGate.shouldSuppressDroneEvent(event)) emit(event);
	};
	subscribeSessionEvents(
		{
			backend,
			emit: gatedEmit,
			messageIds,
			activityTracker,
			abortGate: activeAbortGate,
			blocks: new Map(),
			active: new Set(),
			state: createSessionTraceState(agentDir),
			knowledgeActivity: new KnowledgeActivityBridge(),
		},
		unsubs,
	);
	if (backend.sessions?.onTrustRequest)
		unsubs.push(
			backend.sessions.onTrustRequest((req) =>
				gatedEmit({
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
	subscribeApprovalAndAskBridgeEvents(backend, gatedEmit, activityTracker, unsubs, {
		mapAskRequest,
		mapPermissionRequest,
		mapResolvedDecision,
	});
	if (backend.computeAdapter?.onJobUpdated)
		unsubs.push(
			backend.computeAdapter.onJobUpdated((job) =>
				gatedEmit({ type: "job_updated", job: mapSharedComputeJob(job) }),
			),
		);
	if (backend.onRemoteBindingUpdated)
		unsubs.push(backend.onRemoteBindingUpdated((event) => gatedEmit(event)));
	subscribeScheduleBridgeEvents(backend, gatedEmit, unsubs);
	subscribeHostBusUiEvents(gatedEmit, unsubs);
	return () => {
		for (const unsub of unsubs.splice(0)) {
			try {
				unsub();
			} catch {
				// Ignore teardown errors during shutdown.
			}
		}
		if (ownedAbortGate) activeAbortGate.clearAll();
	};
}
