import type {
	ResearchFrozenPlanRef,
	ResearchParamCardView,
	ResearchParamConventionDiff,
	ResearchParamExcerptPointer,
	ResearchPlanSnapshot,
	ResearchPlanStatus,
	ResearchPlanStorageBackend,
	ResearchSwarmBoardPostSnapshot,
	ResearchSwarmMemberSnapshot,
	ResearchTicketKind,
	ResearchTicketSnapshot,
	ResearchTicketStatus,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	asNum,
	asRec,
	asStr,
	collectStringCandidates,
	isIsolatedVisibility,
	isMarkedIsolated,
	parseJsonSafe,
	parsePayloadJson,
	projectArtifactDigests,
	type Rec,
	stripBoardControlChars,
} from "./research-plans-board-project";

export {
	asNum,
	asRec,
	asStr,
	collectIsolatedTicketIds,
	collectIsolationContext,
	parseJsonSafe,
	projectSwarmBoardPosts,
	projectSwarmMember,
	type Rec,
} from "./research-plans-board-project";

const VALID_KINDS = new Set<ResearchTicketKind>([
	"task",
	"blind_review",
	"question",
	"param_card",
	"blocker",
]);
const VALID_STATUS = new Set<ResearchTicketStatus>([
	"pending",
	"ready",
	"claimed",
	"running",
	"parked",
	"done",
	"blocked",
	"invalidated",
	"failed",
]);

const mapPlanStatus = (raw: unknown): ResearchPlanStatus =>
	raw === "active" || raw === "completed" || raw === "blocked" || raw === "failed"
		? raw
		: raw === "paused"
			? "blocked"
			: raw === "cancelled"
				? "failed"
				: "active";

function projectFrozenRef(raw: unknown): ResearchFrozenPlanRef | undefined {
	const rec = asRec(raw);
	const [planId, planPath, planSha256] = [asStr(rec?.planId), asStr(rec?.planPath), asStr(rec?.planSha256)];
	return planId && planPath && planSha256 ? { planId, planPath, planSha256 } : undefined;
}

function projectParamValue(v: unknown): number | boolean | string | readonly string[] | undefined {
	if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean" || typeof v === "string")
		return v;
	return Array.isArray(v) && v.every((x) => typeof x === "string") ? [...v] : undefined;
}

function projectParamExcerpt(raw: unknown): ResearchParamExcerptPointer | null {
	const ex = asRec(raw);
	const path = asStr(ex?.path ?? ex?.sourcePath);
	if (!path) return null;
	const lineStart = asNum(ex?.lineStart, 1);
	const note = asStr(ex?.note);
	return { path, lineStart, lineEnd: asNum(ex?.lineEnd, lineStart), ...(note ? { note } : {}) };
}

function projectParamCard(raw: unknown): ResearchParamCardView | undefined {
	const rec = asRec(raw);
	const [cardId, studyId] = [asStr(rec?.cardId), asStr(rec?.studyId)];
	if (!cardId || !studyId || !rec) return undefined;
	const parameters: Record<string, number | boolean | string | readonly string[]> = {};
	const excerptPointers: ResearchParamExcerptPointer[] = [];
	const conventionDiffs: ResearchParamConventionDiff[] = [];
	if (Array.isArray(rec.parameters)) {
		for (const item of rec.parameters) {
			const e = asRec(item);
			const key = asStr(e?.name);
			const val = projectParamValue(e?.selectedValue ?? e?.paperValue);
			if (!key || val === undefined || !e) continue;
			parameters[key] = val;
			const ex = projectParamExcerpt(e.excerpt);
			if (ex) excerptPointers.push(ex);
			if (e.localConventionValue !== undefined) {
				conventionDiffs.push({
					key,
					paperValue: String(e.paperValue),
					localValue: String(e.localConventionValue),
					rationale: asStr(e.diffRationale) ?? asStr(e.diffReasonCode) ?? "convention_diff",
				});
			}
		}
	} else {
		for (const [k, v] of Object.entries(asRec(rec.parameters) ?? {})) {
			const pv = projectParamValue(v);
			if (pv !== undefined) parameters[k] = pv;
		}
		for (const item of Array.isArray(rec.excerptPointers) ? rec.excerptPointers : []) {
			const ex = projectParamExcerpt(item);
			if (ex) excerptPointers.push(ex);
		}
		for (const item of Array.isArray(rec.conventionDiffs) ? rec.conventionDiffs : []) {
			const d = asRec(item);
			const key = asStr(d?.key);
			if (key && d)
				conventionDiffs.push({
					key,
					paperValue: String(d.paperValue ?? ""),
					localValue: String(d.localValue ?? ""),
					rationale: asStr(d.rationale) ?? "",
				});
		}
	}
	const frozenPlanRef = projectFrozenRef(rec.frozenPlanRef);
	return {
		cardId,
		studyId,
		parameters,
		excerptPointers,
		...(conventionDiffs.length ? { conventionDiffs } : {}),
		...(frozenPlanRef ? { frozenPlanRef } : {}),
	};
}

function parseJsonArrayOr(raw: unknown, fallback: unknown): unknown {
	if (typeof raw !== "string") return fallback;
	try {
		const parsed = parseJsonSafe(raw);
		return Array.isArray(parsed) ? parsed : fallback;
	} catch {
		return fallback;
	}
}

export function mergeSqliteMemberRow(mRow: Rec): Rec {
	const payload = parsePayloadJson(mRow.payload_json);
	return {
		...(payload ?? {}),
		...mRow,
		memberId: asStr(mRow.member_id) ?? asStr(payload?.memberId),
		displayName: asStr(mRow.display_name) ?? asStr(payload?.displayName),
		roleSummary: asStr(mRow.role_summary) ?? asStr(payload?.roleSummary),
		brief: asStr(mRow.brief) ?? asStr(payload?.brief),
		ephemeral:
			mRow.ephemeral !== undefined && mRow.ephemeral !== null ? Boolean(mRow.ephemeral) : payload?.ephemeral,
		presetBotId: asStr(mRow.preset_bot_id) ?? asStr(payload?.presetBotId),
		status: asStr(mRow.status) ?? asStr(payload?.status),
		model: asStr(mRow.model) ?? asStr(payload?.model),
		currentTicketId: asStr(mRow.current_ticket_id) ?? asStr(payload?.currentTicketId),
		childSessionId: asStr(mRow.child_session_id) ?? asStr(payload?.childSessionId),
		spawnedAt: asStr(mRow.spawned_at) ?? asStr(payload?.spawnedAt),
		updatedAt: asStr(mRow.updated_at) ?? asStr(payload?.updatedAt),
		stoppedAt: asStr(mRow.stopped_at) ?? asStr(payload?.stoppedAt),
		isolated: isMarkedIsolated(mRow) || isMarkedIsolated(payload),
		_candidateTicketIds: collectStringCandidates(
			mRow.current_ticket_id,
			payload?.currentTicketId,
			payload?.current_ticket_id,
		),
		_candidateSessionIds: collectStringCandidates(
			mRow.child_session_id,
			payload?.childSessionId,
			payload?.child_session_id,
		),
	};
}

export function mergeSqliteBoardPostRow(pRow: Rec): Rec {
	const payload = parsePayloadJson(pRow.payload_json);
	const colTicketEmpty = typeof pRow.ticket_id === "string" && !stripBoardControlChars(pRow.ticket_id).trim();
	return {
		...(payload ?? {}),
		...pRow,
		seq: pRow.seq ?? payload?.seq,
		authorId: asStr(pRow.author_id) ?? asStr(payload?.authorId),
		authorName: asStr(pRow.author_name) ?? asStr(payload?.authorName),
		targetIds: parseJsonArrayOr(pRow.target_ids_json, payload?.targetIds),
		artifacts: parseJsonArrayOr(pRow.artifacts_json, payload?.artifacts),
		kind: asStr(pRow.kind) ?? asStr(payload?.kind),
		ticketId: asStr(pRow.ticket_id) ?? asStr(payload?.ticketId) ?? asStr(payload?.ticket_id),
		isolated: isMarkedIsolated(pRow) || isMarkedIsolated(payload),
		text: typeof pRow.text === "string" ? pRow.text : payload?.text,
		createdAt: asStr(pRow.created_at) ?? asStr(payload?.createdAt),
		_columnTicketIdEmpty: colTicketEmpty,
		_candidateTicketIds: collectStringCandidates(pRow.ticket_id, payload?.ticketId, payload?.ticket_id),
	};
}

export function mergeSqliteTicketRow(tRow: Rec): Rec {
	const payload = parsePayloadJson(tRow.payload_json);
	const status = asStr(tRow.status) ?? asStr(payload?.status);
	const colBlind = asStr(tRow.blind_visibility);
	const payBlind = asStr(payload?.blindVisibility) ?? asStr(payload?.blind_visibility);
	const forceIsolated =
		status !== "done" && (isIsolatedVisibility(colBlind) || isIsolatedVisibility(payBlind));
	return {
		...(payload ?? {}),
		...tRow,
		ticketId: asStr(tRow.ticket_id) ?? asStr(payload?.ticketId) ?? asStr(payload?.id),
		kind: asStr(tRow.kind) ?? asStr(payload?.kind),
		status,
		reworkRound: tRow.rework_round ?? payload?.reworkRound,
		maxReworkRounds: tRow.max_rework_rounds ?? payload?.maxReworkRounds,
		blindVisibility: forceIsolated ? "isolated" : (colBlind ?? payBlind),
		tainted:
			tRow.tainted !== undefined && tRow.tainted !== null ? Boolean(tRow.tainted) : Boolean(payload?.tainted),
		updatedAt: asStr(tRow.updated_at) ?? asStr(payload?.updatedAt),
		_candidateSessionIds: collectStringCandidates(
			tRow.child_session_id,
			payload?.childSessionId,
			payload?.child_session_id,
		),
	};
}

export function projectTicket(raw: Rec): ResearchTicketSnapshot | null {
	const id = asStr(raw.ticketId) ?? asStr(raw.id) ?? asStr(raw.ticket_id);
	if (!id) return null;
	const kind: ResearchTicketKind = VALID_KINDS.has(raw.kind as ResearchTicketKind)
		? (raw.kind as ResearchTicketKind)
		: "task";
	const status: ResearchTicketStatus = VALID_STATUS.has(raw.status as ResearchTicketStatus)
		? (raw.status as ResearchTicketStatus)
		: "pending";
	const blindVisibility =
		isIsolatedVisibility(raw.blindVisibility) || isIsolatedVisibility(raw.blind_visibility)
			? "isolated"
			: "revealed";
	const isolatedDraft = blindVisibility === "isolated" && status !== "done";
	const artifactDigests = isolatedDraft ? [] : projectArtifactDigests(raw.artifactDigests);
	const assigneeBotId = asStr(raw.assigneeBotId) ?? asStr(raw.botId) ?? asStr(raw.assignee_bot_id);
	const childSessionId = isolatedDraft ? undefined : asStr(raw.childSessionId);
	const operationId = asStr(raw.operationId);
	const retryReason = isolatedDraft ? undefined : asStr(raw.retryReason);
	const blockerReason = isolatedDraft ? undefined : asStr(raw.blockerReason);
	const pendingParamCard = isolatedDraft ? undefined : projectParamCard(raw.pendingParamCard);
	const frozenPlanRef = isolatedDraft ? undefined : projectFrozenRef(raw.frozenPlanRef);
	const taintSources =
		!isolatedDraft && Array.isArray(raw.taintSources)
			? raw.taintSources.filter((s): s is string => typeof s === "string" && !!s)
			: [];
	return {
		id,
		title: asStr(raw.title) ?? id,
		kind,
		status,
		...(assigneeBotId ? { assigneeBotId } : {}),
		...(childSessionId ? { childSessionId } : {}),
		deps: Array.isArray(raw.deps) ? raw.deps.filter((d): d is string => typeof d === "string" && !!d) : [],
		artifactDigests,
		reworkRound: Math.max(0, Math.floor(asNum(raw.reworkRound ?? raw.rework_round, 0))),
		maxReworkRounds: Math.max(0, Math.floor(asNum(raw.maxReworkRounds ?? raw.max_rework_rounds, 2))),
		blindVisibility,
		tainted: Boolean(raw.tainted),
		taintSources,
		...(operationId ? { operationId } : {}),
		...(retryReason ? { retryReason } : {}),
		...(blockerReason ? { blockerReason } : {}),
		...(pendingParamCard ? { pendingParamCard } : {}),
		...(frozenPlanRef ? { frozenPlanRef } : {}),
		updatedAt: asStr(raw.updatedAt ?? raw.updated_at) ?? new Date(0).toISOString(),
	};
}

export interface ProjectPlanSwarmData {
	readonly members?: readonly ResearchSwarmMemberSnapshot[];
	readonly boardPosts?: readonly ResearchSwarmBoardPostSnapshot[];
	readonly redactedBoardPostCount?: number;
}

export function projectPlan(
	raw: Rec,
	tickets: ResearchTicketSnapshot[],
	storageBackend: ResearchPlanStorageBackend,
	swarm?: ProjectPlanSwarmData,
): ResearchPlanSnapshot | null {
	const planId = asStr(raw.planId ?? raw.plan_id);
	if (!planId) return null;
	const projectDir = asStr(raw.projectDir ?? raw.project_dir);
	return {
		planId,
		title: asStr(raw.title) ?? planId,
		...(projectDir ? { projectDir } : {}),
		status: mapPlanStatus(raw.status),
		storageBackend,
		rootBudgetUsed: Math.max(0, asNum(raw.rootBudgetUsed ?? raw.root_budget_used, 0)),
		rootBudgetLimit: Math.max(0, asNum(raw.rootBudgetLimit ?? raw.root_budget_limit, 0)),
		tickets,
		members: swarm?.members ?? [],
		boardPosts: swarm?.boardPosts ?? [],
		redactedBoardPostCount: swarm?.redactedBoardPostCount ?? 0,
		createdAt: asStr(raw.createdAt ?? raw.created_at) ?? new Date(0).toISOString(),
		updatedAt: asStr(raw.updatedAt ?? raw.updated_at) ?? new Date(0).toISOString(),
	};
}
