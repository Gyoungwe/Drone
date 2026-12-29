import type {
	DispatchEvent,
	AskRequest as SharedAskRequest,
	PermissionRequest as SharedPermissionRequest,
	PermissionResolved as SharedPermissionResolved,
} from "@drone/shared";
import type { BackendServices } from "../create-backend";
import { subscribeLabTaskUpdated, subscribeMemoryGroomSuggested } from "../extensions/host-ui-event-bridges";
import type { SessionActivityTracker } from "./activity-classifier";
import type {
	AskQuestionOption,
	AskRequest,
	DroneEvent,
	PermissionDecision,
	PermissionRequest,
	ScheduleRunUpdatedEvent,
} from "./types";

const SCHEDULE_RUN_KINDS = new Set<DispatchEvent["kind"]>(["started", "completed", "failed", "skipped"]);

function mapAskOption(opt: SharedAskRequest["questions"][number]["options"][number]): AskQuestionOption {
	if (!opt.description && opt.recommended !== true) return opt.label;
	return {
		label: opt.label,
		...(opt.description ? { description: opt.description } : {}),
		...(opt.recommended === true ? { recommended: true } : {}),
	};
}

export function mapAskRequest(req: SharedAskRequest): AskRequest {
	return {
		requestId: req.id,
		sessionId: req.sessionId,
		title: req.title ?? req.questions[0]?.prompt ?? "Question",
		...(req.kind ? { kind: req.kind } : {}),
		...(req.source ? { source: req.source } : {}),
		questions: req.questions.map((q) => ({
			id: q.id,
			prompt: q.prompt,
			options: q.options.map(mapAskOption),
			multiSelect: q.type === "multi",
			...(q.recommendation ? { recommendation: q.recommendation } : {}),
			...(typeof q.allowCustomText === "boolean" ? { allowCustomText: q.allowCustomText } : {}),
		})),
	};
}

export function mapResolvedDecision(res: SharedPermissionResolved): PermissionDecision {
	if (!res.answered || res.answer === "deny") return "deny";
	if (res.answer === "allowAlways") return "always";
	return res.answer === "allowSession" ? "session" : "once";
}

function resolvePermissionRisk(req: SharedPermissionRequest): PermissionRequest["risk"] {
	if (req.scenario === "credential_grant") return "low";
	if (req.scenario === "bash_irreversible" || req.scenario === "protected_write") return "high";
	if ((req.scenario === "mcp_read" || req.scenario === "bash_read") && !req.sessionOnly && !req.explicit) {
		return "low";
	}
	return req.kind === "command" || req.sessionOnly === true ? "high" : "medium";
}

export function mapPermissionRequest(req: SharedPermissionRequest): PermissionRequest {
	return {
		requestId: req.id,
		sessionId: req.sessionId,
		action: req.kind ?? "tool",
		subject: req.title,
		risk: resolvePermissionRisk(req),
		sessionOnly: req.sessionOnly,
		explicit: req.explicit,
		sessionScope: req.sessionScope,
		notes: typeof req.message === "string" ? req.message : undefined,
		...(req.scenario ? { scenario: req.scenario } : {}),
		...(req.intentSummary ? { intentSummary: req.intentSummary } : {}),
		...(req.options ? { options: req.options } : {}),
		...(req.allowDenyFeedback !== undefined ? { allowDenyFeedback: req.allowDenyFeedback } : {}),
		...(req.credentialContext ? { credentialContext: req.credentialContext } : {}),
		...(req.resourceProposalContext ? { resourceProposalContext: req.resourceProposalContext } : {}),
	};
}

interface ExtendedDispatchEvent extends DispatchEvent {
	readonly auditRunId?: string;
	readonly proposalCount?: number;
	readonly tokenUsage?: number;
	readonly durationMs?: number;
}

function extractScheduleId(triggerId: string): string | undefined {
	const atIndex = triggerId.indexOf("@");
	const prefix = atIndex > 0 ? triggerId.slice(0, atIndex).trim() : "";
	return prefix || undefined;
}

function mapDispatchOutcome(ev: DispatchEvent): ScheduleRunUpdatedEvent["outcome"] | null {
	if (!SCHEDULE_RUN_KINDS.has(ev.kind)) return null;
	if (ev.kind === "started") return "running";
	if (ev.kind === "skipped") return "skipped";
	if (ev.kind === "failed") return "failed";
	return ev.verdict === "blocked" ? "failed" : "passed";
}

export function mapDispatchEventToScheduleRunUpdated(
	event: DispatchEvent,
	startedAt?: number,
): ScheduleRunUpdatedEvent | null {
	if (event.source !== "schedule") return null;
	const outcome = mapDispatchOutcome(event);
	if (!outcome) return null;
	const ext = event as ExtendedDispatchEvent;
	const scheduleId = extractScheduleId(event.triggerId);
	const runId = event.taskId?.trim() || event.triggerId;
	const summary = event.summary?.trim() || event.reason?.trim() || undefined;
	const durationMs =
		typeof ext.durationMs === "number" && Number.isFinite(ext.durationMs)
			? Math.max(0, ext.durationMs)
			: outcome !== "running" && startedAt !== undefined
				? Math.max(0, event.at - startedAt)
				: undefined;
	const tokenUsage =
		typeof ext.tokenUsage === "number" && Number.isFinite(ext.tokenUsage) && ext.tokenUsage >= 0
			? Math.trunc(ext.tokenUsage)
			: undefined;
	const proposalCount =
		typeof ext.proposalCount === "number" && Number.isFinite(ext.proposalCount) && ext.proposalCount >= 0
			? Math.trunc(ext.proposalCount)
			: undefined;

	return {
		type: "schedule_run_updated",
		...(scheduleId ? { scheduleId } : {}),
		botId: event.botId,
		runId,
		outcome,
		...(event.handoffId ? { handoffId: event.handoffId } : {}),
		...(typeof ext.auditRunId === "string" && ext.auditRunId.trim()
			? { auditRunId: ext.auditRunId.trim() }
			: {}),
		...(proposalCount !== undefined ? { proposalCount } : {}),
		...(summary ? { summary } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(tokenUsage !== undefined ? { tokenUsage } : {}),
		updatedAt: event.at,
	};
}

/** Subscribes schedule calendar updates and `bots.dispatch.onEvent` into `DroneEvent` stream. */
export function subscribeScheduleBridgeEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	unsubs: Array<() => void>,
): void {
	if (backend.sessions?.onScheduleUpdated) unsubs.push(backend.sessions.onScheduleUpdated(emit));
	if (!backend.bots?.dispatch?.onEvent) return;
	const startedAtByRun = new Map<string, number>();
	unsubs.push(
		backend.bots.dispatch.onEvent((ev) => {
			if (ev.source !== "schedule") return;
			const runKey = ev.taskId?.trim() || ev.triggerId;
			if (ev.kind === "started") {
				startedAtByRun.set(runKey, ev.at);
				if (startedAtByRun.size > 256) {
					const oldest = startedAtByRun.keys().next().value;
					if (oldest) startedAtByRun.delete(oldest);
				}
			}
			const startedAt = startedAtByRun.get(runKey);
			const mapped = mapDispatchEventToScheduleRunUpdated(ev, startedAt);
			if (ev.kind === "completed" || ev.kind === "failed" || ev.kind === "skipped") {
				startedAtByRun.delete(runKey);
			}
			if (mapped) emit(mapped);
		}),
	);
}

function emitWaitActivityChange(
	tracker: SessionActivityTracker,
	sessionId: string,
	requestId: string,
	entering: boolean,
	emit: (event: DroneEvent) => void,
): void {
	if (!sessionId) return;
	const prev = tracker.get(sessionId);
	const next = entering
		? tracker.onWaitingUser(sessionId, requestId)
		: tracker.onWaitingUserResolved(sessionId, requestId);
	if (!next) {
		if (!entering && prev?.kind === "waiting_user") {
			emit({
				type: "tool_stage",
				sessionId,
				stage: "已完成",
				phase: "done",
				activityKind: "done",
				activityLabel: "已完成",
			});
		}
		return;
	}
	if (prev?.kind === next.kind && prev?.label === next.label) return;
	emit({
		type: "tool_stage",
		sessionId,
		stage: next.label,
		phase: "running",
		activityKind: next.kind,
		activityLabel: next.label,
	});
}

/** Subscribes ask/permission request & resolution streams and syncs `waiting_user` live activity. */
export function subscribeApprovalAndAskBridgeEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	tracker: SessionActivityTracker,
	unsubs: Array<() => void>,
	mappers: {
		mapAskRequest: (req: SharedAskRequest) => AskRequest;
		mapPermissionRequest: (req: SharedPermissionRequest) => PermissionRequest;
		mapResolvedDecision: (res: SharedPermissionResolved) => PermissionDecision;
	},
): void {
	const pushWait = (ev: DroneEvent, sid: string, rid: string, enter: boolean) => {
		emit(ev);
		emitWaitActivityChange(tracker, sid, rid, enter, emit);
	};
	if (backend.sessions?.onAskRequest)
		unsubs.push(
			backend.sessions.onAskRequest((r) =>
				pushWait(
					{ type: "ask_request", request: mappers.mapAskRequest(r) },
					r.sessionId,
					`ask:${r.id}`,
					true,
				),
			),
		);
	if (backend.sessions?.onAskResolved)
		unsubs.push(
			backend.sessions.onAskResolved(({ sessionId, requestId }) =>
				pushWait({ type: "ask_resolved", sessionId, requestId }, sessionId, `ask:${requestId}`, false),
			),
		);
	if (backend.approvals?.onRequest)
		unsubs.push(
			backend.approvals.onRequest((r) =>
				pushWait(
					{ type: "permission_request", request: mappers.mapPermissionRequest(r) },
					r.sessionId,
					`perm:${r.id}`,
					true,
				),
			),
		);
	if (backend.approvals?.onResolved)
		unsubs.push(
			backend.approvals.onResolved((r) =>
				pushWait(
					{ type: "permission_resolved", requestId: r.requestId, decision: mappers.mapResolvedDecision(r) },
					r.sessionId,
					`perm:${r.requestId}`,
					false,
				),
			),
		);
}

/** Forwards session-bus UI notifications (`task.updated/v1` and `memory.groom.suggested`) to `DroneEvent`. */
export function subscribeHostBusUiEvents(emit: (event: DroneEvent) => void, unsubs: Array<() => void>): void {
	unsubs.push(subscribeLabTaskUpdated((job) => emit({ type: "job_updated", job })));
	unsubs.push(subscribeMemoryGroomSuggested((event) => emit(event)));
}
