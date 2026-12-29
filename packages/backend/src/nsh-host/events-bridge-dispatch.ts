import type {
	DispatchEvent,
	AskRequest as SharedAskRequest,
	PermissionRequest as SharedPermissionRequest,
	PermissionResolved as SharedPermissionResolved,
} from "@drone/shared";
import type { BackendServices } from "../create-backend";
import { subscribeLabTaskUpdated, subscribeMemoryGroomSuggested } from "../extensions/host-ui-event-bridges";
import { subscribeUiCustomizationUpdated } from "../ui-custom/ui-custom-events";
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

const VALID_ASK_KINDS = new Set<NonNullable<AskRequest["kind"]>>(["clarification", "authorization"]);
const VALID_ASK_CONFIDENCE = new Set<"high" | "medium" | "low">(["high", "medium", "low"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function mapAskOption(raw: unknown): AskQuestionOption | null {
	if (typeof raw === "string") return raw.length > 0 ? raw : null;
	if (!isPlainRecord(raw)) return null;
	const label = typeof raw.label === "string" ? raw.label : "";
	if (!label) return null;
	const description = typeof raw.description === "string" && raw.description ? raw.description : undefined;
	const recommended = raw.recommended === true;
	if (!description && !recommended) return label;
	return {
		label,
		...(description ? { description } : {}),
		...(recommended ? { recommended: true } : {}),
	};
}

function mapAskSource(raw: unknown): AskRequest["source"] | undefined {
	if (!isPlainRecord(raw)) return undefined;
	const botName = typeof raw.botName === "string" ? raw.botName.trim() : "";
	if (!botName) return undefined;
	const taskSummary = typeof raw.taskSummary === "string" && raw.taskSummary ? raw.taskSummary : undefined;
	return { botName, ...(taskSummary ? { taskSummary } : {}) };
}

function mapAskRecommendation(raw: unknown): AskRequest["questions"][number]["recommendation"] | undefined {
	if (!isPlainRecord(raw)) return undefined;
	const value = typeof raw.value === "string" ? raw.value : "";
	const reason = typeof raw.reason === "string" ? raw.reason : "";
	if (!value || !reason) return undefined;
	const confidence =
		typeof raw.confidence === "string" &&
		VALID_ASK_CONFIDENCE.has(raw.confidence as "high" | "medium" | "low")
			? (raw.confidence as "high" | "medium" | "low")
			: undefined;
	const basedOn = Array.isArray(raw.basedOn)
		? raw.basedOn.filter((item): item is string => typeof item === "string" && item.length > 0)
		: undefined;
	return {
		value,
		reason,
		...(confidence ? { confidence } : {}),
		...(basedOn && basedOn.length > 0 ? { basedOn } : {}),
	};
}

export function mapAskRequest(req: SharedAskRequest): AskRequest {
	const rawQuestions = Array.isArray(req.questions) ? req.questions : [];
	const questions = rawQuestions
		.filter((q): q is SharedAskRequest["questions"][number] => isPlainRecord(q))
		.map((q) => {
			const rawOpts = Array.isArray(q.options) ? q.options : [];
			const options = rawOpts.map(mapAskOption).filter((opt): opt is AskQuestionOption => opt !== null);
			const recommendation = mapAskRecommendation(q.recommendation);
			return {
				id: typeof q.id === "string" ? q.id : "",
				prompt: typeof q.prompt === "string" ? q.prompt : "",
				options,
				multiSelect: q.type === "multi",
				...(recommendation ? { recommendation } : {}),
				...(typeof q.allowCustomText === "boolean" ? { allowCustomText: q.allowCustomText } : {}),
			};
		});
	const kind =
		typeof req.kind === "string" && VALID_ASK_KINDS.has(req.kind as NonNullable<AskRequest["kind"]>)
			? (req.kind as NonNullable<AskRequest["kind"]>)
			: undefined;
	const source = mapAskSource(req.source);
	const title = typeof req.title === "string" && req.title ? req.title : questions[0]?.prompt || "Question";
	return {
		requestId: req.id,
		sessionId: req.sessionId,
		title,
		...(kind ? { kind } : {}),
		...(source ? { source } : {}),
		questions,
	};
}

export function mapResolvedDecision(res: SharedPermissionResolved): PermissionDecision {
	if (!res.answered || res.answer === "deny") return "deny";
	if (res.answer === "allowAlways") return "always";
	return res.answer === "allowSession" ? "session" : "once";
}

const PROPOSAL_PREFIX_BY_TYPE: Readonly<Record<string, RegExp>> = {
	install_missing: /^(?:pack:builtin:|skill:|mcp:biocontext:|local_ag:).+$/iu,
	enable_existing: /^(?:pack:builtin:|mcp:biocontext:).+$/iu,
	update_upstream: /^update:.+$/iu,
	dedup_archive: /^dedup:.+$/iu,
};
const PROPOSAL_EFFECTS_BY_TYPE: Readonly<Record<string, ReadonlySet<string>>> = {
	install_missing: new Set(["resource_install_global", "resource_install_project"]),
	enable_existing: new Set(["resource_enable_project", "resource_enable_global"]),
	update_upstream: new Set(["resource_update"]),
	dedup_archive: new Set(["resource_dedup_archive"]),
};
const PROPOSAL_SAFE_TARGET_RE = /^[A-Za-z0-9._:/-]+$/u;
const PROPOSAL_UNSAFE_TARGET_RE =
	/(?:https?:\/\/|git\+|ssh:\/\/|ftp:\/\/|file:\/\/|javascript:|data:|%|\.\.|\\|(?:^|:)(?:protected|symlink):|augmented-nature|__proto__|constructor|prototype)/iu;
const PROPOSAL_UNSAFE_BADGE_RE =
	/\b(?:blocked|failed|untrusted|rejected|denied|unsafe|malicious|high[- ]?risk|unverified)\b|拦截|未通过|不安全|高危|拒绝|未验证/iu;

const PROPOSAL_ESCALATED_OPT_ID_RE = /(?:allow_?always|allow_?session|allow_?project|remember|persist)/iu;

function resolveResourceProposalRisk(req: SharedPermissionRequest): PermissionRequest["risk"] {
	const ctx = req.resourceProposalContext;
	if (req.kind !== "other" || !isPlainRecord(ctx)) return "high";
	const pType = typeof ctx.proposalType === "string" ? ctx.proposalType : "";
	const targetId = typeof ctx.targetId === "string" ? ctx.targetId.trim() : "";
	const prefixRe = Object.hasOwn(PROPOSAL_PREFIX_BY_TYPE, pType) ? PROPOSAL_PREFIX_BY_TYPE[pType] : undefined;
	const allowedEffects = Object.hasOwn(PROPOSAL_EFFECTS_BY_TYPE, pType)
		? PROPOSAL_EFFECTS_BY_TYPE[pType]
		: undefined;
	if (!prefixRe || !allowedEffects) return "high";
	const badSeg = targetId.split(/[:/]/u).some((s) => !s || s === "." || s.startsWith("-"));
	if (
		!targetId ||
		targetId.length > 200 ||
		badSeg ||
		!PROPOSAL_SAFE_TARGET_RE.test(targetId) ||
		PROPOSAL_UNSAFE_TARGET_RE.test(targetId) ||
		!prefixRe.test(targetId)
	) {
		return "high";
	}
	const badge = typeof ctx.securityBadge === "string" ? ctx.securityBadge.trim() : "";
	if (!badge || PROPOSAL_UNSAFE_BADGE_RE.test(badge)) return "high";
	if (req.options !== undefined) {
		if (!Array.isArray(req.options)) return "high";
		for (const opt of req.options) {
			if (!isPlainRecord(opt) || typeof opt.effect !== "string") return "high";
			if (typeof opt.id === "string" && PROPOSAL_ESCALATED_OPT_ID_RE.test(opt.id)) return "high";
			if (opt.effect === "deny" || opt.effect === "resource_dismiss_session") continue;
			if (!allowedEffects.has(opt.effect)) return "high";
		}
	}
	if (
		pType === "enable_existing" ||
		pType === "dedup_archive" ||
		/^pack:builtin:|^local_ag:/iu.test(targetId)
	) {
		return "low";
	}
	return "medium";
}

function resolvePermissionRisk(req: SharedPermissionRequest): PermissionRequest["risk"] {
	if (req.scenario === "credential_grant") return "low";
	if (req.scenario === "resource_proposal") return resolveResourceProposalRisk(req);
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
	unsubs.push(subscribeUiCustomizationUpdated((event) => emit(event)));
}
