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
import { asNum, asRec, asStr, projectArtifactDigests, type Rec } from "./research-plans-board-project";

export {
	asNum,
	asRec,
	asStr,
	collectIsolatedTicketIds,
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

export function projectTicket(raw: Rec): ResearchTicketSnapshot | null {
	const id = asStr(raw.ticketId ?? raw.id);
	if (!id) return null;
	const kind: ResearchTicketKind = VALID_KINDS.has(raw.kind as ResearchTicketKind)
		? (raw.kind as ResearchTicketKind)
		: "task";
	const status: ResearchTicketStatus = VALID_STATUS.has(raw.status as ResearchTicketStatus)
		? (raw.status as ResearchTicketStatus)
		: "pending";
	const blindVisibility =
		raw.blindVisibility === "isolated" || raw.blind_visibility === "isolated" ? "isolated" : "revealed";
	const isolatedDraft = blindVisibility === "isolated" && status !== "done";
	const artifactDigests = isolatedDraft ? [] : projectArtifactDigests(raw.artifactDigests);
	const assigneeBotId = asStr(raw.assigneeBotId ?? raw.botId);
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
