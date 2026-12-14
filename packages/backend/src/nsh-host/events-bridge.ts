import type {
	SessionEvent,
	AskRequest as SharedAskRequest,
	ComputeJob as SharedComputeJob,
	PermissionRequest as SharedPermissionRequest,
} from "@drone/shared";
import { routeHintDisplay } from "@drone/shared";
import type { BackendServices } from "../create-backend";
import {
	capabilityStep,
	childSnapshot,
	modelErrorStep,
	panelSnapshot,
	recallSteps,
	routing,
	toolStep,
} from "./conversation-trace";
import { formatThinkingDetail, messageHasThinkingBlock, readReasoningTokens } from "./trace-detail";
import type {
	AskRequest,
	ComputeJob,
	DroneEvent,
	PermissionDecision,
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
	const details = typeof req.message === "string" ? req.message : undefined;
	return {
		requestId: req.id,
		sessionId: req.sessionId,
		action: req.kind ?? "tool",
		subject: req.title,
		risk: req.kind === "command" ? "high" : "medium",
		sessionOnly: req.sessionOnly,
		explicit: req.explicit,
		sessionScope: req.sessionScope,
		notes: details,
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

type TraceEvent = DroneEvent & {
	messageId?: string;
	steps?: ProcessTraceStep[];
	handoff?: SubagentHandoffSnapshot;
};

interface SessionTraceState {
	readonly toolArgsBySession: Map<string, Map<string, unknown>>;
	readonly thinkingBuffers: Map<string, string>;
	readonly thinkingStartedAt: Map<string, number>;
	readonly hasThinkingBlock: Set<string>;
}

const MAX_THINKING_BUFFER = 2000;

function createSessionTraceState(): SessionTraceState {
	return {
		toolArgsBySession: new Map(),
		thinkingBuffers: new Map(),
		thinkingStartedAt: new Map(),
		hasThinkingBlock: new Set(),
	};
}

function clearSessionTraceState(state: SessionTraceState, sessionId: string): void {
	state.toolArgsBySession.delete(sessionId);
	state.hasThinkingBlock.delete(sessionId);
	const prefix = `${sessionId}:`;
	for (const key of state.thinkingBuffers.keys()) {
		if (key.startsWith(prefix)) state.thinkingBuffers.delete(key);
	}
	for (const key of state.thinkingStartedAt.keys()) {
		if (key.startsWith(prefix)) state.thinkingStartedAt.delete(key);
	}
}

function mapThinkingUpdate(
	sessionId: string,
	messageId: string,
	delta: Extract<SessionEvent, { type: "message_update" }>["assistantMessageEvent"],
	state: SessionTraceState,
): ProcessTraceStep | null {
	if (delta.type !== "thinking_start" && delta.type !== "thinking_delta" && delta.type !== "thinking_end") {
		return null;
	}
	const key = `${sessionId}:${delta.contentIndex}`;
	const id = `think-${messageId}-${delta.contentIndex}`;
	state.hasThinkingBlock.add(sessionId);
	if (delta.type === "thinking_start") {
		state.thinkingStartedAt.set(key, Date.now());
		state.thinkingBuffers.set(key, "");
		return { id, kind: "thinking", label: "思考中", status: "running" };
	}
	if (delta.type === "thinking_delta") {
		const prev = state.thinkingBuffers.get(key) ?? "";
		const next =
			prev.length < MAX_THINKING_BUFFER ? (prev + delta.delta).slice(0, MAX_THINKING_BUFFER) : prev;
		state.thinkingBuffers.set(key, next);
		const detail = formatThinkingDetail(next);
		return { id, kind: "thinking", label: "思考中", status: "running", ...(detail ? { detail } : {}) };
	}
	const buf = state.thinkingBuffers.get(key) ?? "";
	const started = state.thinkingStartedAt.get(key);
	const durationMs = started !== undefined ? Math.max(0, Date.now() - started) : undefined;
	state.thinkingBuffers.delete(key);
	state.thinkingStartedAt.delete(key);
	const finalText = typeof delta.content === "string" && delta.content ? delta.content : buf;
	const detail = formatThinkingDetail(finalText);
	return {
		id,
		kind: "thinking",
		label: "思考过程",
		status: "done",
		...(durationMs !== undefined ? { durationMs } : {}),
		...(detail ? { detail } : {}),
	};
}

function mapMessageEnd(
	sessionId: string,
	messageId: string,
	message: Extract<SessionEvent, { type: "message_end" }>["message"],
	state: SessionTraceState,
): ProcessTraceStep | null {
	const hint = routeHintDisplay(message);
	if (hint) return routing(hint.route);
	if (message.role === "assistant" && message.stopReason === "error")
		return modelErrorStep(message.errorMessage);
	if (
		message.role === "assistant" &&
		!state.hasThinkingBlock.has(sessionId) &&
		!messageHasThinkingBlock(message)
	) {
		const reasoning = readReasoningTokens(message);
		if (reasoning > 0)
			return {
				id: `think-usage-${messageId}`,
				kind: "thinking",
				label: "深度思考",
				status: "done",
				detail: `模型已完成深度思考（${reasoning} tokens；当前 agy CLI 流式协议未返回思考原文）`,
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
		let argsMap = state.toolArgsBySession.get(sessionId);
		if (!argsMap) {
			argsMap = new Map();
			state.toolArgsBySession.set(sessionId, argsMap);
		}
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
	state: SessionTraceState,
): TraceEvent | null {
	const trace = (steps: ProcessTraceStep[], handoff?: SubagentHandoffSnapshot): TraceEvent => ({
		type: "tool_stage",
		sessionId,
		messageId,
		steps,
		handoff,
		stage: steps[0]?.label ?? "子助手",
		phase:
			steps[0]?.status ??
			(handoff?.status === "completed" ? "done" : handoff?.status === "failed" ? "error" : "running"),
	});
	if (event.type === "entry_appended") {
		const step = capabilityStep(event.entry);
		return step ? trace([step]) : null;
	}
	if (event.type === "context_evaporated") return { type: event.type, sessionId, count: event.count };
	if (event.type === "context_recall") {
		const steps = recallSteps(event.recall);
		return steps.length ? trace(steps) : null;
	}
	if (event.type === "subagent_lifecycle")
		return trace([], {
			...childSnapshot(
				event.childSessionId,
				event.botName,
				event.lifecycleState,
				event.summary || event.needsInputReason,
			),
			revision: event.revision,
			verdict: event.verdict,
			readOnly: !event.resumable && event.lifecycleState !== "running",
			artifactCount: event.artifacts?.length,
			checkCount: event.checksRun?.length,
			failedChecks: event.checksRun?.filter((check) => check.status === "failed").length,
		});
	if (event.type === "subagent_run") {
		const child = panelSnapshot(event.run);
		return child ? trace([], child) : null;
	}
	if (event.type === "message_end") {
		const step = mapMessageEnd(sessionId, messageId, event.message, state);
		return step ? trace([step]) : null;
	}
	if (event.type === "message_update") {
		const thinkingStep = mapThinkingUpdate(sessionId, messageId, event.assistantMessageEvent, state);
		if (thinkingStep) return trace([thinkingStep]);
		if (event.assistantMessageEvent.type === "text_delta")
			return { type: "stream_delta", sessionId, messageId, delta: event.assistantMessageEvent.delta };
	}
	if (event.type === "agent_end")
		return { type: "stream_delta", sessionId, messageId, delta: "", done: true };
	if (event.type === "tool_execution_start" || event.type === "tool_execution_end")
		return trace([mapToolExecution(sessionId, event, state)]);
	return null;
}

function subscribeSessionEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	messageIds: Map<string, string>,
	unsubs: Array<() => void>,
) {
	const blocks = new Map<string, number>();
	const state = createSessionTraceState();

	if (backend.sessions?.onEvent) {
		unsubs.push(
			backend.sessions.onEvent((sessionId, event) => {
				if (event.type === "message_start" && event.message.role === "assistant") {
					blocks.set(sessionId, event.message.timestamp);
					state.hasThinkingBlock.delete(sessionId);
				}
				const id = messageIds.get(sessionId) ?? `msg_${sessionId}`;
				const mapped = mapSessionEvent(sessionId, event, id, state);
				if (mapped?.type === "tool_stage" && mapped.steps)
					mapped.steps = mapped.steps.map((step) =>
						step.kind === "thinking" ? { ...step, id: `${step.id}-${blocks.get(sessionId) ?? 0}` } : step,
					);
				if (event.type === "agent_end") {
					blocks.delete(sessionId);
					clearSessionTraceState(state, sessionId);
				}
				if (mapped?.type === "stream_delta") {
					mapped.messageId = messageIds.get(sessionId) ?? mapped.messageId;
					if (mapped.done) messageIds.delete(sessionId);
				}
				if (mapped) emit(mapped);
			}),
		);
	}
}

/**
 * Bridges `BackendServices` event streams into the unified `DroneEvent` union.
 * Returns a single idempotent cleanup callback that detaches every listener.
 */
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
	if (backend.sessions?.onAskRequest) {
		unsubs.push(
			backend.sessions.onAskRequest((req) => {
				emit({ type: "ask_request", request: mapAskRequest(req) });
			}),
		);
	}
	if (backend.sessions?.onAskResolved) {
		unsubs.push(
			backend.sessions.onAskResolved(({ sessionId, requestId }) => {
				emit({ type: "ask_resolved", sessionId, requestId });
			}),
		);
	}
	if (backend.approvals?.onRequest) {
		unsubs.push(
			backend.approvals.onRequest((req) => {
				emit({ type: "permission_request", request: mapPermissionRequest(req) });
			}),
		);
	}
	if (backend.approvals?.onResolved) {
		unsubs.push(
			backend.approvals.onResolved((res) => {
				if (res.answered) return;
				const decision: PermissionDecision = "deny";
				emit({ type: "permission_resolved", requestId: res.requestId, decision });
			}),
		);
	}
	if (backend.computeAdapter?.onJobUpdated) {
		unsubs.push(
			backend.computeAdapter.onJobUpdated((job) => {
				emit({ type: "job_updated", job: mapSharedComputeJob(job) });
			}),
		);
	}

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
