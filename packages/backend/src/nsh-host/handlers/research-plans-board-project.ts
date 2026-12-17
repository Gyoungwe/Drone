import type {
	ResearchArtifactDigestView,
	ResearchSwarmBoardPostKind,
	ResearchSwarmBoardPostSnapshot,
	ResearchSwarmMemberSnapshot,
	ResearchSwarmMemberStatus,
	ResearchTicketSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";

export type Rec = Record<string, unknown>;

export const asRec = (v: unknown): Rec | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null;

export const asStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

export const asNum = (v: unknown, fb = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fb);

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

export function collectIsolatedTicketIds(tickets: readonly ResearchTicketSnapshot[]): Set<string> {
	return new Set(
		tickets.filter((t) => t.blindVisibility === "isolated" && t.status !== "done").map((t) => t.id),
	);
}

export function projectSwarmMember(
	raw: Rec,
	isolatedTicketIds: ReadonlySet<string>,
): ResearchSwarmMemberSnapshot | null {
	const memberId = asStr(raw.memberId ?? raw.member_id);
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
	const briefRaw = typeof raw.brief === "string" ? raw.brief : "";
	const brief = clampUtf16(stripBoardControlChars(briefRaw).trim(), MAX_MEMBER_BRIEF_CHARS);
	const status: ResearchSwarmMemberStatus = VALID_MEMBER_STATUS.has(raw.status as ResearchSwarmMemberStatus)
		? (raw.status as ResearchSwarmMemberStatus)
		: "idle";
	const capRec = asRec(raw.capabilities);
	const capabilities = {
		exec: Boolean(capRec?.exec ?? raw.cap_exec),
		egress: Boolean(capRec?.egress ?? raw.cap_egress),
	};
	const presetBotId = asStr(raw.presetBotId ?? raw.preset_bot_id);
	const model = asStr(raw.model);
	const currentTicketId = asStr(raw.currentTicketId ?? raw.current_ticket_id);
	const isIsolatedMember = Boolean(currentTicketId && isolatedTicketIds.has(currentTicketId));
	const childSessionId = isIsolatedMember ? undefined : asStr(raw.childSessionId ?? raw.child_session_id);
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

export function projectSwarmBoardPosts(
	rawPosts: readonly Rec[],
	tickets: readonly ResearchTicketSnapshot[],
): { boardPosts: ResearchSwarmBoardPostSnapshot[]; redactedBoardPostCount: number } {
	const isolatedTicketIds = collectIsolatedTicketIds(tickets);
	const doneTicketIds = new Set(tickets.filter((t) => t.status === "done").map((t) => t.id));
	const projected: ResearchSwarmBoardPostSnapshot[] = [];
	let redactedBoardPostCount = 0;

	for (const raw of rawPosts) {
		const ticketId = asStr(raw.ticketId ?? raw.ticket_id);
		const markedIsolated = raw.isolated === true || raw.isolated === 1;
		// Fail-closed: isolated posts are only revealed when their ticketId exists and is done.
		if (markedIsolated) {
			if (!ticketId || !doneTicketIds.has(ticketId)) {
				redactedBoardPostCount += 1;
				continue;
			}
		} else if (ticketId && isolatedTicketIds.has(ticketId)) {
			redactedBoardPostCount += 1;
			continue;
		}
		const authorId = asStr(raw.authorId ?? raw.author_id);
		if (!authorId) continue;
		const authorNameRaw = asStr(raw.authorName ?? raw.author_name);
		const authorName = authorNameRaw
			? clampUtf16(stripBoardControlChars(authorNameRaw).trim(), MAX_DISPLAY_NAME_CHARS) || undefined
			: undefined;
		const rawTargets = raw.targetIds ?? raw.target_ids;
		const targetIds = Array.isArray(rawTargets)
			? rawTargets.filter((t): t is string => typeof t === "string" && Boolean(t.trim())).map((t) => t.trim())
			: [];
		const kind: ResearchSwarmBoardPostKind = VALID_BOARD_POST_KINDS.has(
			raw.kind as ResearchSwarmBoardPostKind,
		)
			? (raw.kind as ResearchSwarmBoardPostKind)
			: "progress";
		const textRaw = typeof raw.text === "string" ? raw.text : "";
		const text = clampUtf16(stripBoardControlChars(textRaw).trim(), MAX_POST_TEXT_CHARS);
		const artifacts = projectArtifactDigests(raw.artifacts);
		const createdAt = asStr(raw.createdAt ?? raw.created_at) ?? new Date(0).toISOString();
		projected.push({
			seq: Math.max(0, Math.floor(asNum(raw.seq, 0))),
			authorId,
			...(authorName ? { authorName } : {}),
			targetIds,
			kind,
			...(ticketId ? { ticketId } : {}),
			text,
			...(artifacts.length > 0 ? { artifacts } : {}),
			createdAt,
		});
	}

	projected.sort((a, b) => a.seq - b.seq || a.createdAt.localeCompare(b.createdAt));
	const boardPosts = projected.length > MAX_BOARD_POSTS ? projected.slice(-MAX_BOARD_POSTS) : projected;
	return { boardPosts, redactedBoardPostCount };
}
