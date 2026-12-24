import type {
	ResearchFrozenPlanRef,
	ResearchParamCardView,
	ResearchParamConventionDiff,
	ResearchParamExcerptPointer,
	ResearchPlanStatus,
	ResearchSwarmBoardPostKind,
	ResearchSwarmBoardPostSnapshot,
	ResearchSwarmMemberSnapshot,
	ResearchSwarmMemberStatus,
	ResearchTicketKind,
	ResearchTicketSnapshot,
	ResearchTicketStatus,
	ScopedResearchPlanSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type {
	PiBotsIsolatedBlindSessionsResult,
	PiBotsProjectedPlanBoard,
} from "../../extensions/pi-bots-bridge";
import {
	asNum,
	asRec,
	asStr,
	clampUtf16,
	projectArtifactDigests,
	type Rec,
	stripBoardControlChars,
} from "./research-plans-board-project";

const MAX_POST_TEXT_CHARS = 4000;
const MAX_MEMBER_BRIEF_CHARS = 2000;
const MAX_MEMBER_ROLE_CHARS = 200;
const MAX_DISPLAY_NAME_CHARS = 200;
const normKey = (raw: string): string => stripBoardControlChars(raw).trim().toLowerCase();

export const mapPlanStatus = (raw: unknown): ResearchPlanStatus =>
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

function adaptProjectedTicket(raw: Rec): ResearchTicketSnapshot | null {
	const id = asStr(raw.ticketId) ?? asStr(raw.id);
	if (!id) return null;
	const pendingParamCard = projectParamCard(raw.pendingParamCard);
	const frozenPlanRef = projectFrozenRef(raw.frozenPlanRef);
	const assigneeBotId = asStr(raw.claimedBy) ?? asStr(raw.assigneeBotId);
	const childSessionId = asStr(raw.childSessionId);
	const operationId = asStr(raw.operationId);
	const retryReason = asStr(raw.retryReason);
	const blockerReason = asStr(raw.blockerReason);
	return {
		id,
		title: asStr(raw.title) ?? id,
		kind: (asStr(raw.kind) ?? "task") as ResearchTicketKind,
		status: (asStr(raw.status) ?? "pending") as ResearchTicketStatus,
		...(assigneeBotId ? { assigneeBotId } : {}),
		...(childSessionId ? { childSessionId } : {}),
		deps: Array.isArray(raw.deps) ? raw.deps.filter((d): d is string => typeof d === "string" && !!d) : [],
		artifactDigests: projectArtifactDigests(raw.artifactDigests),
		reworkRound: Math.max(0, Math.floor(asNum(raw.reworkRound, 0))),
		maxReworkRounds: Math.max(0, Math.floor(asNum(raw.maxReworkRounds, 2))),
		blindVisibility: raw.blindVisibility === "isolated" ? "isolated" : "revealed",
		tainted: Boolean(raw.tainted),
		taintSources: Array.isArray(raw.taintSources)
			? raw.taintSources.filter((s): s is string => typeof s === "string" && !!s)
			: [],
		...(operationId ? { operationId } : {}),
		...(retryReason ? { retryReason } : {}),
		...(blockerReason ? { blockerReason } : {}),
		...(pendingParamCard ? { pendingParamCard } : {}),
		...(frozenPlanRef ? { frozenPlanRef } : {}),
		updatedAt: asStr(raw.updatedAt) ?? new Date(0).toISOString(),
	};
}

function matchesIsolatedAssignee(
	isolatedAssignees: ReadonlySet<string> | undefined,
	candidate: string | undefined,
): boolean {
	if (!isolatedAssignees || !candidate) return false;
	const key = normKey(candidate);
	if (!key) return false;
	for (const entry of isolatedAssignees) {
		if (entry === key || entry.startsWith(`${key}:`)) return true;
	}
	return false;
}

function adaptProjectedMember(
	raw: Rec,
	isolatedSessions?: ReadonlySet<string>,
	isolatedAssignees?: ReadonlySet<string>,
): ResearchSwarmMemberSnapshot | null {
	const memberId = asStr(raw.memberId);
	if (!memberId) return null;
	const cap = asRec(raw.capabilities);
	const presetBotId = asStr(raw.presetBotId);
	const model = asStr(raw.model);
	const currentTicketId = asStr(raw.currentTicketId);
	const rawSessionId = asStr(raw.childSessionId);
	const hideSession =
		Boolean(rawSessionId && isolatedSessions?.has(rawSessionId)) ||
		matchesIsolatedAssignee(isolatedAssignees, memberId) ||
		matchesIsolatedAssignee(isolatedAssignees, presetBotId);
	const childSessionId = hideSession ? undefined : rawSessionId;
	const stoppedAt = asStr(raw.stoppedAt);
	const spawnedAt = asStr(raw.spawnedAt) ?? new Date(0).toISOString();
	const displayNameRaw = asStr(raw.displayName) ?? memberId;
	const displayName =
		clampUtf16(stripBoardControlChars(displayNameRaw).trim(), MAX_DISPLAY_NAME_CHARS) || memberId;
	const roleSummary = clampUtf16(
		stripBoardControlChars(typeof raw.roleSummary === "string" ? raw.roleSummary : "").trim(),
		MAX_MEMBER_ROLE_CHARS,
	);
	const brief = clampUtf16(
		stripBoardControlChars(typeof raw.brief === "string" ? raw.brief : "").trim(),
		MAX_MEMBER_BRIEF_CHARS,
	);
	return {
		memberId,
		displayName,
		roleSummary,
		brief,
		ephemeral: Boolean(raw.ephemeral),
		...(presetBotId ? { presetBotId } : {}),
		status: (asStr(raw.status) ?? "idle") as ResearchSwarmMemberStatus,
		capabilities: { exec: Boolean(cap?.exec), egress: Boolean(cap?.egress) },
		...(model ? { model } : {}),
		...(currentTicketId ? { currentTicketId } : {}),
		...(childSessionId ? { childSessionId } : {}),
		spawnedAt,
		updatedAt: asStr(raw.updatedAt) ?? spawnedAt,
		...(stoppedAt ? { stoppedAt } : {}),
	};
}

function adaptProjectedBoardPost(raw: Rec): ResearchSwarmBoardPostSnapshot | null {
	const authorId = asStr(raw.authorId);
	if (!authorId) return null;
	const authorNameRaw = asStr(raw.authorName);
	const authorName = authorNameRaw
		? clampUtf16(stripBoardControlChars(authorNameRaw).trim(), MAX_DISPLAY_NAME_CHARS) || undefined
		: undefined;
	const ticketId = asStr(raw.ticketId);
	const artifacts = projectArtifactDigests(raw.artifacts);
	const text = clampUtf16(
		stripBoardControlChars(typeof raw.text === "string" ? raw.text : "").trim(),
		MAX_POST_TEXT_CHARS,
	);
	return {
		seq: Math.max(0, Math.floor(asNum(raw.seq, 0))),
		authorId,
		...(authorName ? { authorName } : {}),
		targetIds: Array.isArray(raw.targetIds)
			? raw.targetIds.filter((t): t is string => typeof t === "string" && !!t)
			: [],
		kind: (asStr(raw.kind) ?? "progress") as ResearchSwarmBoardPostKind,
		...(ticketId ? { ticketId } : {}),
		text,
		...(artifacts.length > 0 ? { artifacts } : {}),
		createdAt: asStr(raw.createdAt) ?? new Date(0).toISOString(),
	};
}

/** Adapts `@gyoungwe/pi-bots/store` board projection into the NSH protocol snapshot contract. */
export function adaptProjectedPlanBoard(
	board: PiBotsProjectedPlanBoard,
	blind?: PiBotsIsolatedBlindSessionsResult,
): ScopedResearchPlanSnapshot {
	const isolatedAssignees = blind?.isolatedAssigneeKeysByPlan.get(board.planId);
	return {
		planId: board.planId,
		title: board.title,
		...(board.projectDir ? { projectDir: board.projectDir } : {}),
		...(board.projectName ? { projectName: board.projectName } : {}),
		...(board.sessionId ? { sessionId: board.sessionId } : {}),
		status: mapPlanStatus(board.status),
		storageBackend: board.storageBackend,
		rootBudgetUsed: Math.max(0, asNum(board.rootBudgetUsed, 0)),
		rootBudgetLimit: Math.max(0, asNum(board.rootBudgetLimit, 0)),
		tickets: board.tickets.flatMap((t) => {
			const adapted = adaptProjectedTicket(t);
			return adapted ? [adapted] : [];
		}),
		members: board.members.flatMap((m) => {
			const adapted = adaptProjectedMember(m, blind?.sessionIds, isolatedAssignees);
			return adapted ? [adapted] : [];
		}),
		boardPosts: board.boardPosts.flatMap((p) => {
			const adapted = adaptProjectedBoardPost(p);
			return adapted ? [adapted] : [];
		}),
		redactedBoardPostCount: Math.max(0, Math.floor(asNum(board.redactedBoardPostCount, 0))),
		createdAt: board.createdAt,
		updatedAt: board.updatedAt,
	};
}
