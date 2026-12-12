import type {
	SessionEvent,
	AskRequest as SharedAskRequest,
	ComputeJob as SharedComputeJob,
	PermissionRequest as SharedPermissionRequest,
} from "@drone/shared";
import type { BackendServices } from "../create-backend";
import type { AskRequest, ComputeJob, DroneEvent, PermissionDecision, PermissionRequest } from "./types";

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

function mapSessionEvent(sessionId: string, event: SessionEvent): DroneEvent | null {
	const messageId = `msg_${sessionId}`;
	if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
		return { type: "stream_delta", sessionId, messageId, delta: event.assistantMessageEvent.delta };
	if (event.type === "agent_end")
		return { type: "stream_delta", sessionId, messageId, delta: "", done: true };
	if (event.type === "tool_execution_start")
		return { type: "tool_stage", sessionId, stage: event.toolName, phase: "running" };
	if (event.type === "tool_execution_end")
		return { type: "tool_stage", sessionId, stage: event.toolName, phase: event.isError ? "error" : "done" };
	return null;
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

	if (backend.sessions?.onEvent) {
		unsubs.push(
			backend.sessions.onEvent((sessionId, event) => {
				const mapped = mapSessionEvent(sessionId, event);
				if (mapped?.type === "stream_delta") {
					mapped.messageId = messageIds.get(sessionId) ?? mapped.messageId;
					if (mapped.done) messageIds.delete(sessionId);
				}
				if (mapped) emit(mapped);
			}),
		);
	}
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
