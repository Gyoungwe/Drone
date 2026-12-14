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
function mapSessionEvent(sessionId: string, event: SessionEvent, messageId: string): TraceEvent | null {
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
		const hint = routeHintDisplay(event.message);
		if (hint) return trace([routing(hint.route)]);
		if (event.message.role === "assistant" && event.message.stopReason === "error")
			return trace([modelErrorStep(event.message.errorMessage)]);
	}
	if (event.type === "message_update") {
		const delta = event.assistantMessageEvent;
		if (delta.type === "thinking_start" || delta.type === "thinking_end")
			return trace([
				{
					id: `think-${messageId}-${delta.contentIndex}`,
					kind: "thinking",
					label: "思考",
					status: delta.type === "thinking_start" ? "running" : "done",
				},
			]);
	}
	if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
		return { type: "stream_delta", sessionId, messageId, delta: event.assistantMessageEvent.delta };
	if (event.type === "agent_end")
		return { type: "stream_delta", sessionId, messageId, delta: "", done: true };
	if (event.type === "tool_execution_start")
		return trace([toolStep(event.toolCallId, event.toolName, "running")]);
	if (event.type === "tool_execution_end") {
		const details = (event.result as { details?: unknown })?.details;
		return trace([toolStep(event.toolCallId, event.toolName, event.isError ? "error" : "done", details)]);
	}
	return null;
}

function subscribeSessionEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	messageIds: Map<string, string>,
	unsubs: Array<() => void>,
) {
	const blocks = new Map<string, number>();

	if (backend.sessions?.onEvent) {
		unsubs.push(
			backend.sessions.onEvent((sessionId, event) => {
				if (event.type === "message_start" && event.message.role === "assistant")
					blocks.set(sessionId, event.message.timestamp);
				const id = messageIds.get(sessionId) ?? `msg_${sessionId}`;
				const mapped = mapSessionEvent(sessionId, event, id);
				if (mapped?.type === "tool_stage" && mapped.steps)
					mapped.steps = mapped.steps.map((step) =>
						step.kind === "thinking" ? { ...step, id: `${step.id}-${blocks.get(sessionId) ?? 0}` } : step,
					);
				if (event.type === "agent_end") blocks.delete(sessionId);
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
