import type {
	ResearchArtifactDigestView,
	ResearchSwarmBoardPostKind,
	ResearchSwarmBoardPostSnapshot,
	ResearchSwarmMemberSnapshot,
	ResearchSwarmMemberStatus,
	ResearchTicketSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";

const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type Rec = Record<string, unknown>;

export const asRec = (v: unknown): Rec | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null;

export const asStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

export const asNum = (v: unknown, fb = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fb);

export const parseJsonSafe = (raw: string): unknown =>
	JSON.parse(raw, (k, v) => (UNSAFE_JSON_KEYS.has(k) ? undefined : v)) as unknown;

export function parsePayloadJson(raw: unknown): Rec | null {
	if (typeof raw !== "string") return null;
	try {
		return asRec(parseJsonSafe(raw));
	} catch {
		return null;
	}
}

const VALID_MEMBER_STATUS = new Set<ResearchSwarmMemberStatus>([
	"working",
	"waiting",
	"idle",
	"done",
	"failed",
	"stopped",
]);

const VALID_BOARD_POST_KINDS = new Set<ResearchSwarmBoardPostKind>([
	"brief",
	"progress",
	"handoff",
	"review",
	"question",
	"decision",
	"system",
]);

const MAX_BOARD_POSTS = 500;
const MAX_POST_TEXT_CHARS = 4000;
const MAX_MEMBER_BRIEF_CHARS = 2000;
const MAX_MEMBER_ROLE_CHARS = 200;
const MAX_DISPLAY_NAME_CHARS = 200;

const CONTROL_AND_BIDI_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0 (except tab/LF), DEL, C1, zero-width, and BiDi controls
	/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;

export function stripBoardControlChars(raw: string): string {
	return raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n").replaceAll(CONTROL_AND_BIDI_RE, "");
}

export function clampUtf16(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const end = text.charCodeAt(maxChars - 1);
	return end >= 0xd800 && end <= 0xdbff ? text.slice(0, maxChars - 1) : text.slice(0, maxChars);
}

export function projectArtifactDigests(raw: unknown): ResearchArtifactDigestView[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item) => {
		const r = asRec(item);
		const p = asStr(r?.path);
		const s = asStr(r?.sha256);
		return p && s ? [{ path: p, sha256: s }] : [];
	});
}

export function normalizeTicketKey(raw: string): string {
	return stripBoardControlChars(raw).trim().toLowerCase();
}

export function isIsolatedVisibility(v: unknown): boolean {
	return typeof v === "string" && normalizeTicketKey(v) === "isolated";
}

export function isMarkedIsolated(raw: Rec | null | undefined): boolean {
	if (!raw) return false;
	const iso = raw.isolated;
	if (iso === true || iso === 1) return true;
	if (typeof iso === "string") {
		const norm = normalizeTicketKey(iso);
		if (norm === "true" || norm === "1" || norm === "isolated") return true;
	}
	return isIsolatedVisibility(raw.blindVisibility) || isIsolatedVisibility(raw.blind_visibility);
}

export function collectStringCandidates(...values: unknown[]): string[] {
	const out: string[] = [];
	const push = (val: unknown): void => {
		if (typeof val === "string") {
			const clean = stripBoardControlChars(val).trim();
			if (clean) out.push(clean);
			return;
		}
		if (Array.isArray(val)) {
			for (const item of val) push(item);
		}
	};
	for (const val of values) push(val);
	return out;
}

export interface IsolationContext {
	readonly isolatedTicketKeys: ReadonlySet<string>;
	readonly isolatedAssigneeKeys: ReadonlySet<string>;
	readonly isolatedSessionIds: ReadonlySet<string>;
}

export function collectIsolatedTicketIds(tickets: readonly ResearchTicketSnapshot[]): Set<string> {
	return new Set(
		tickets
			.filter((t) => t.blindVisibility === "isolated" && t.status !== "done")
			.map((t) => normalizeTicketKey(t.id)),
	);
}

export function collectIsolationContext(
	tickets: readonly ResearchTicketSnapshot[],
	rawTickets?: readonly Rec[],
): IsolationContext {
	const isolatedTicketKeys = collectIsolatedTicketIds(tickets);
	for (const raw of rawTickets ?? []) {
		if (asStr(raw.status) === "done") continue;
		if (!(isIsolatedVisibility(raw.blindVisibility) || isIsolatedVisibility(raw.blind_visibility))) continue;
		for (const id of collectStringCandidates(raw.ticketId, raw.id, raw.ticket_id)) {
			isolatedTicketKeys.add(normalizeTicketKey(id));
		}
	}
	const isolatedAssigneeKeys = new Set<string>();
	const isolatedSessionIds = new Set<string>();
	for (const t of tickets) {
		if (t.blindVisibility === "isolated" && t.status !== "done" && t.assigneeBotId) {
			isolatedAssigneeKeys.add(normalizeTicketKey(t.assigneeBotId));
		}
	}
	for (const raw of rawTickets ?? []) {
		const ids = collectStringCandidates(raw.ticketId, raw.id, raw.ticket_id);
		const isIso =
			ids.some((id) => isolatedTicketKeys.has(normalizeTicketKey(id))) ||
			(asStr(raw.status) !== "done" &&
				(isIsolatedVisibility(raw.blindVisibility) || isIsolatedVisibility(raw.blind_visibility)));
		if (!isIso) continue;
		for (const sid of collectStringCandidates(
			raw.childSessionId,
			raw.child_session_id,
			raw._candidateSessionIds,
		)) {
			isolatedSessionIds.add(sid);
		}
		for (const assignee of collectStringCandidates(raw.assigneeBotId, raw.botId, raw.assignee_bot_id)) {
			isolatedAssigneeKeys.add(normalizeTicketKey(assignee));
		}
	}
	return { isolatedTicketKeys, isolatedAssigneeKeys, isolatedSessionIds };
}

function toIsolationContext(isolation: ReadonlySet<string> | IsolationContext): IsolationContext {
	return isolation instanceof Set
		? {
				isolatedTicketKeys: new Set([...isolation].map(normalizeTicketKey)),
				isolatedAssigneeKeys: new Set<string>(),
				isolatedSessionIds: new Set<string>(),
			}
		: (isolation as IsolationContext);
}

function isMemberIsolated(raw: Rec, memberId: string, ctx: IsolationContext): boolean {
	if (isMarkedIsolated(raw) || ctx.isolatedAssigneeKeys.has(normalizeTicketKey(memberId))) return true;
	const tickets = collectStringCandidates(
		raw.currentTicketId,
		raw.current_ticket_id,
		raw._candidateTicketIds,
	);
	if (tickets.some((tid) => ctx.isolatedTicketKeys.has(normalizeTicketKey(tid)))) return true;
	const sessions = collectStringCandidates(
		raw.childSessionId,
		raw.child_session_id,
		raw._candidateSessionIds,
	);
	return sessions.some((sid) => ctx.isolatedSessionIds.has(sid));
}

export function projectSwarmMember(
	raw: Rec,
	isolation: ReadonlySet<string> | IsolationContext,
): ResearchSwarmMemberSnapshot | null {
	const memberId = asStr(raw.memberId) ?? asStr(raw.member_id);
	if (!memberId) return null;
	const displayNameRaw = asStr(raw.displayName ?? raw.display_name) ?? memberId;
	const displayName =
		clampUtf16(stripBoardControlChars(displayNameRaw).trim(), MAX_DISPLAY_NAME_CHARS) || memberId;
	const roleSummaryRaw =
		typeof raw.roleSummary === "string"
			? raw.roleSummary
			: typeof raw.role_summary === "string"
				? raw.role_summary
				: "";
	const roleSummary = clampUtf16(stripBoardControlChars(roleSummaryRaw).trim(), MAX_MEMBER_ROLE_CHARS);
	const brief = clampUtf16(
		stripBoardControlChars(typeof raw.brief === "string" ? raw.brief : "").trim(),
		MAX_MEMBER_BRIEF_CHARS,
	);
	const status: ResearchSwarmMemberStatus = VALID_MEMBER_STATUS.has(raw.status as ResearchSwarmMemberStatus)
		? (raw.status as ResearchSwarmMemberStatus)
		: "idle";
	const capRec = asRec(raw.capabilities);
	const capabilities = {
		exec: Boolean(raw.cap_exec !== undefined && raw.cap_exec !== null ? raw.cap_exec : capRec?.exec),
		egress: Boolean(
			raw.cap_egress !== undefined && raw.cap_egress !== null ? raw.cap_egress : capRec?.egress,
		),
	};
	const presetBotId = asStr(raw.presetBotId ?? raw.preset_bot_id);
	const model = asStr(raw.model);
	const currentTicketRaw = asStr(raw.currentTicketId) ?? asStr(raw.current_ticket_id);
	const currentTicketId = currentTicketRaw
		? stripBoardControlChars(currentTicketRaw).trim() || undefined
		: undefined;
	const childSessionId = isMemberIsolated(raw, memberId, toIsolationContext(isolation))
		? undefined
		: (asStr(raw.childSessionId) ?? asStr(raw.child_session_id));
	const spawnedAt =
		asStr(raw.spawnedAt ?? raw.spawned_at ?? raw.createdAt ?? raw.created_at) ?? new Date(0).toISOString();
	const updatedAt = asStr(raw.updatedAt ?? raw.updated_at) ?? spawnedAt;
	const stoppedAt = asStr(raw.stoppedAt ?? raw.stopped_at);
	return {
		memberId,
		displayName,
		roleSummary,
		brief,
		ephemeral: Boolean(raw.ephemeral),
		...(presetBotId ? { presetBotId } : {}),
		status,
		capabilities,
		...(model ? { model } : {}),
		...(currentTicketId ? { currentTicketId } : {}),
		...(childSessionId ? { childSessionId } : {}),
		spawnedAt,
		updatedAt,
		...(stoppedAt ? { stoppedAt } : {}),
	};
}

function shouldRedactBoardPost(
	raw: Rec,
	ticketId: string | undefined,
	isolatedTicketKeys: ReadonlySet<string>,
	doneTicketIds: ReadonlySet<string>,
	isolatedAssigneeKeys: ReadonlySet<string>,
): boolean {
	const candidates = collectStringCandidates(raw.ticketId, raw.ticket_id, raw._candidateTicketIds);
	if (
		candidates.length === 0 &&
		collectStringCandidates(raw.authorId, raw.author_id).some((a) =>
			isolatedAssigneeKeys.has(normalizeTicketKey(a)),
		)
	) {
		return true;
	}
	if (candidates.some((tid) => isolatedTicketKeys.has(normalizeTicketKey(tid)))) return true;
	if (!isMarkedIsolated(raw)) return false;
	// Fail-closed: marked-isolated posts reveal ONLY when column did not blank ticket_id
	// and every candidate ticketId is a non-isolated done ticket.
	return !(
		raw._columnTicketIdEmpty !== true &&
		Boolean(ticketId) &&
		doneTicketIds.has(ticketId as string) &&
		candidates.length > 0 &&
		candidates.every((cid) => doneTicketIds.has(cid))
	);
}

function buildBoardPostSnapshot(
	raw: Rec,
	ticketId: string | undefined,
): ResearchSwarmBoardPostSnapshot | null {
	const authorId = asStr(raw.authorId) ?? asStr(raw.author_id);
	if (!authorId) return null;
	const authorNameRaw = asStr(raw.authorName ?? raw.author_name);
	const authorName = authorNameRaw
		? clampUtf16(stripBoardControlChars(authorNameRaw).trim(), MAX_DISPLAY_NAME_CHARS) || undefined
		: undefined;
	const rawTargets = raw.targetIds ?? raw.target_ids;
	const targetIds = Array.isArray(rawTargets)
		? rawTargets.flatMap((t) => {
				if (typeof t !== "string") return [];
				const clean = stripBoardControlChars(t).trim();
				return clean ? [clean] : [];
			})
		: [];
	const kind: ResearchSwarmBoardPostKind = VALID_BOARD_POST_KINDS.has(raw.kind as ResearchSwarmBoardPostKind)
		? (raw.kind as ResearchSwarmBoardPostKind)
		: "progress";
	const text = clampUtf16(
		stripBoardControlChars(typeof raw.text === "string" ? raw.text : "").trim(),
		MAX_POST_TEXT_CHARS,
	);
	const artifacts = projectArtifactDigests(raw.artifacts);
	return {
		seq: Math.max(0, Math.floor(asNum(raw.seq, 0))),
		authorId,
		...(authorName ? { authorName } : {}),
		targetIds,
		kind,
		...(ticketId ? { ticketId } : {}),
		text,
		...(artifacts.length > 0 ? { artifacts } : {}),
		createdAt: asStr(raw.createdAt ?? raw.created_at) ?? new Date(0).toISOString(),
	};
}

export function projectSwarmBoardPosts(
	rawPosts: readonly Rec[],
	tickets: readonly ResearchTicketSnapshot[],
	isolation: IsolationContext = collectIsolationContext(tickets),
): { boardPosts: ResearchSwarmBoardPostSnapshot[]; redactedBoardPostCount: number } {
	const isolatedTicketKeys = isolation.isolatedTicketKeys;
	const doneTicketIds = new Set(
		tickets
			.filter((t) => t.status === "done" && !isolatedTicketKeys.has(normalizeTicketKey(t.id)))
			.map((t) => stripBoardControlChars(t.id).trim()),
	);
	const projected: ResearchSwarmBoardPostSnapshot[] = [];
	let redactedBoardPostCount = 0;

	for (const raw of rawPosts) {
		const primaryRaw = asStr(raw.ticketId) ?? asStr(raw.ticket_id);
		const ticketId = primaryRaw ? stripBoardControlChars(primaryRaw).trim() || undefined : undefined;
		if (
			shouldRedactBoardPost(raw, ticketId, isolatedTicketKeys, doneTicketIds, isolation.isolatedAssigneeKeys)
		) {
			redactedBoardPostCount += 1;
			continue;
		}
		const post = buildBoardPostSnapshot(raw, ticketId);
		if (post) projected.push(post);
	}

	projected.sort((a, b) => a.seq - b.seq || a.createdAt.localeCompare(b.createdAt));
	const boardPosts = projected.length > MAX_BOARD_POSTS ? projected.slice(-MAX_BOARD_POSTS) : projected;
	return { boardPosts, redactedBoardPostCount };
}
