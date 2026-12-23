import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ResearchPlanSnapshot } from "@gyoungwe/drone-contracts/nsh-protocol";
import { areSameProjectPathsSync } from "../project/project-path";
import { isInsideDir, loadAllPlansChecked, resolveSafeStoreDir } from "./handlers/research-plans";
import {
	asRec,
	asStr,
	collectStringCandidates,
	isIsolatedVisibility,
	isMarkedIsolated,
	parsePayloadJson,
	stripBoardControlChars,
} from "./handlers/research-plans-board-project";
import { readJsonBounded } from "./handoff-reconcile";

const MAX_LEDGER_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SQLITE_FILE_BYTES = 64 * 1024 * 1024;
const normKey = (raw: string): string => stripBoardControlChars(raw).trim().toLowerCase();

export interface PlanIsolationIndex {
	readonly ok: boolean;
	readonly plans: readonly ResearchPlanSnapshot[];
	readonly isolatedSessionIds: ReadonlySet<string>;
}

export interface PlanIsolationScope {
	readonly sessionId: string;
	readonly cwd: string;
	readonly plansLoaded?: boolean;
	readonly plansFailed?: boolean;
	readonly plans?: readonly ResearchPlanSnapshot[];
	readonly isolatedSessionIds?: ReadonlySet<string>;
}

function entryExistsNoFollow(filePath: string): boolean {
	return Boolean(lstatSync(filePath, { throwIfNoEntry: false }));
}

function isSafeRegularFileWithinLimit(storeDir: string, filePath: string, maxBytes: number): boolean {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return false;
	try {
		return isInsideDir(storeDir, realpathSync(filePath));
	} catch {
		return false;
	}
}

function inspectPlanStoreSafety(
	agentDir: string,
): { ok: false } | { ok: true; mode: "none" | "sqlite" | "ledger" } {
	const baseSt = lstatSync(agentDir, { throwIfNoEntry: false });
	if (!baseSt) return { ok: true, mode: "none" };
	if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) return { ok: false };
	const rawStoreDir = join(agentDir, "pi-bots");
	const dirSt = lstatSync(rawStoreDir, { throwIfNoEntry: false });
	if (!dirSt) return { ok: true, mode: "none" };
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { ok: false };
	const storeDir = resolveSafeStoreDir(agentDir);
	if (!storeDir) return { ok: false };
	const sqlitePath = join(storeDir, "plans.sqlite");
	const hasSqlite = entryExistsNoFollow(sqlitePath);
	const hasWal = entryExistsNoFollow(`${sqlitePath}-wal`);
	const hasShm = entryExistsNoFollow(`${sqlitePath}-shm`);
	if (hasSqlite || hasWal || hasShm) {
		if (!hasSqlite || !isSafeRegularFileWithinLimit(storeDir, sqlitePath, MAX_SQLITE_FILE_BYTES)) {
			return { ok: false };
		}
		if (hasWal && !isSafeRegularFileWithinLimit(storeDir, `${sqlitePath}-wal`, MAX_SQLITE_FILE_BYTES)) {
			return { ok: false };
		}
		if (hasShm && !isSafeRegularFileWithinLimit(storeDir, `${sqlitePath}-shm`, MAX_SQLITE_FILE_BYTES)) {
			return { ok: false };
		}
		return { ok: true, mode: "sqlite" };
	}
	const ledgerPath = join(storeDir, "plans-ledger.json");
	if (!entryExistsNoFollow(ledgerPath)) return { ok: true, mode: "none" };
	if (!isSafeRegularFileWithinLimit(storeDir, ledgerPath, MAX_LEDGER_FILE_BYTES)) return { ok: false };
	return { ok: true, mode: "ledger" };
}

function collectIsolatedSessionsFromRows(
	tickets: readonly Record<string, unknown>[],
	members: readonly Record<string, unknown>[],
	out: Set<string>,
): void {
	const isolatedTicketIds = new Set<string>();
	const isolatedAssigneeKeys = new Set<string>();
	for (const row of tickets) {
		const p = parsePayloadJson(row.payload_json);
		if ((asStr(row.status) ?? asStr(p?.status)) === "done") continue;
		if (!isMarkedIsolated(row) && !isMarkedIsolated(p)) continue;
		for (const tid of collectStringCandidates(row.ticket_id, row.ticketId, row.id, p?.ticketId, p?.id))
			isolatedTicketIds.add(normKey(tid));
		for (const aid of collectStringCandidates(
			row.assignee_bot_id,
			row.assigneeBotId,
			row.botId,
			p?.assigneeBotId,
			p?.assignee_bot_id,
			p?.botId,
		))
			isolatedAssigneeKeys.add(normKey(aid));
		for (const sid of collectStringCandidates(
			row.child_session_id,
			row.childSessionId,
			p?.childSessionId,
			p?.child_session_id,
		))
			out.add(sid);
	}
	for (const row of members) {
		const p = parsePayloadJson(row.payload_json);
		const tids = collectStringCandidates(
			row.current_ticket_id,
			row.currentTicketId,
			p?.currentTicketId,
			p?.current_ticket_id,
		);
		const memberIds = collectStringCandidates(
			row.member_id,
			row.memberId,
			row.id,
			p?.memberId,
			p?.member_id,
			p?.id,
		);
		if (
			!isMarkedIsolated(row) &&
			!isMarkedIsolated(p) &&
			!tids.some((id) => isolatedTicketIds.has(normKey(id))) &&
			!memberIds.some((id) => isolatedAssigneeKeys.has(normKey(id)))
		)
			continue;
		for (const sid of collectStringCandidates(
			row.child_session_id,
			row.childSessionId,
			p?.childSessionId,
			p?.child_session_id,
		))
			out.add(sid);
	}
}

async function readIsolatedSessionsFromSqlite(
	agentDir: string,
	planIds: readonly string[],
): Promise<Set<string> | null> {
	const storeDir = resolveSafeStoreDir(agentDir);
	if (!storeDir) return null;
	const sqlitePath = join(storeDir, "plans.sqlite");
	if (!isSafeRegularFileWithinLimit(storeDir, sqlitePath, MAX_SQLITE_FILE_BYTES)) return null;
	const hasWal = entryExistsNoFollow(`${sqlitePath}-wal`);
	const hasShm = entryExistsNoFollow(`${sqlitePath}-shm`);
	if (
		(hasWal && !isSafeRegularFileWithinLimit(storeDir, `${sqlitePath}-wal`, MAX_SQLITE_FILE_BYTES)) ||
		(hasShm && !isSafeRegularFileWithinLimit(storeDir, `${sqlitePath}-shm`, MAX_SQLITE_FILE_BYTES))
	)
		return null;
	const target =
		hasWal || hasShm
			? sqlitePath
			: Object.assign(pathToFileURL(sqlitePath), { search: "?mode=ro&immutable=1" });
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(target, { readOnly: true, timeout: 1500 });
	const sessions = new Set<string>();
	try {
		const hasMembers = Boolean(
			db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='swarm_members'").get(),
		);
		const ticketStmt = db.prepare(
			"SELECT ticket_id, status, assignee_bot_id, blind_visibility, child_session_id, payload_json FROM tickets WHERE plan_id = ?",
		);
		const memberStmt = hasMembers
			? db.prepare(
					"SELECT member_id, current_ticket_id, child_session_id, payload_json FROM swarm_members WHERE plan_id = ?",
				)
			: null;
		for (const planId of planIds) {
			collectIsolatedSessionsFromRows(
				ticketStmt.all(planId) as Record<string, unknown>[],
				(memberStmt?.all(planId) as Record<string, unknown>[] | undefined) ?? [],
				sessions,
			);
		}
		return sessions;
	} catch {
		return null;
	} finally {
		db.close();
	}
}

function readIsolatedSessionsFromLedger(agentDir: string, planIds: ReadonlySet<string>): Set<string> | null {
	const sessions = new Set<string>();
	const ledger = asRec(
		readJsonBounded(join(agentDir, "pi-bots", "plans-ledger.json"), MAX_LEDGER_FILE_BYTES, []),
	);
	if (!ledger) return null;
	const forPlans = (raw: unknown) =>
		(Array.isArray(raw) ? raw : [])
			.map(asRec)
			.filter((r): r is Record<string, unknown> =>
				Boolean(r && planIds.has(asStr(r.planId ?? r.plan_id) ?? "")),
			);
	collectIsolatedSessionsFromRows(forPlans(ledger.tickets), forPlans(ledger.members), sessions);
	return sessions;
}

export function hasPlanStoreFiles(agentDir: string): boolean {
	const dir = join(agentDir, "pi-bots");
	const dirSt = lstatSync(dir, { throwIfNoEntry: false });
	if (dirSt?.isSymbolicLink()) return true;
	return (
		entryExistsNoFollow(join(dir, "plans.sqlite")) ||
		entryExistsNoFollow(join(dir, "plans.sqlite-wal")) ||
		entryExistsNoFollow(join(dir, "plans.sqlite-shm")) ||
		entryExistsNoFollow(join(dir, "plans-ledger.json"))
	);
}

export async function loadPlanIsolationIndex(agentDir: string, cwd: string): Promise<PlanIsolationIndex> {
	const safety = inspectPlanStoreSafety(agentDir);
	if (!safety.ok) return { ok: false, plans: [], isolatedSessionIds: new Set() };
	if (safety.mode === "none") return { ok: true, plans: [], isolatedSessionIds: new Set() };
	const result = await loadAllPlansChecked(agentDir);
	if (!result.ok) return { ok: false, plans: [], isolatedSessionIds: new Set() };
	const plans = result.plans.filter((p) =>
		Boolean(p.projectDir && areSameProjectPathsSync(p.projectDir, cwd)),
	);
	const isoPlans = plans.filter((p) =>
		p.tickets.some((t) => isIsolatedVisibility(t.blindVisibility) && t.status !== "done"),
	);
	if (isoPlans.length === 0) return { ok: true, plans, isolatedSessionIds: new Set() };
	if (safety.mode === "sqlite") {
		const sids = await readIsolatedSessionsFromSqlite(
			agentDir,
			isoPlans.map((p) => p.planId),
		);
		if (!sids) return { ok: false, plans: [], isolatedSessionIds: new Set() };
		return { ok: true, plans, isolatedSessionIds: sids };
	}
	const sids = readIsolatedSessionsFromLedger(agentDir, new Set(isoPlans.map((p) => p.planId)));
	if (!sids) return { ok: false, plans: [], isolatedSessionIds: new Set() };
	return { ok: true, plans, isolatedSessionIds: sids };
}

export function resolveMemberDisplayName(
	plan: ResearchPlanSnapshot,
	run: { to: string; sessionId: string },
): string | undefined {
	return (
		plan.members?.find((m) => m.childSessionId === run.sessionId)?.displayName ??
		plan.members?.find((m) => m.memberId === run.to)?.displayName
	);
}

export function isRunIsolatedInPlan(
	plan: ResearchPlanSnapshot,
	run: { to: string; sessionId: string },
	options?: { readonly isolatedSessionIds?: ReadonlySet<string>; readonly strictUnassigned?: boolean },
): boolean {
	if (options?.isolatedSessionIds?.has(run.sessionId)) return true;
	const isolatedTickets = plan.tickets.filter((t) => t.blindVisibility === "isolated" && t.status !== "done");
	if (isolatedTickets.length === 0) return false;
	const runTo = normKey(run.to);
	const matchingMembers = (plan.members ?? []).filter(
		(m) =>
			m.childSessionId === run.sessionId ||
			normKey(m.memberId) === runTo ||
			(m.presetBotId ? normKey(m.presetBotId) === runTo : false),
	);
	for (const ticket of isolatedTickets) {
		const ticketIdKey = normKey(ticket.id);
		const ticketAssigneeKey = ticket.assigneeBotId ? normKey(ticket.assigneeBotId) : "";
		if (ticketAssigneeKey && ticketAssigneeKey === runTo) return true;
		if (ticket.childSessionId && ticket.childSessionId === run.sessionId) return true;
		for (const member of matchingMembers) {
			if (member.currentTicketId && normKey(member.currentTicketId) === ticketIdKey) return true;
			if (ticketAssigneeKey && normKey(member.memberId) === ticketAssigneeKey) return true;
			if (!member.childSessionId && normKey(member.memberId) === runTo) return true;
		}
		if (
			options?.strictUnassigned !== false &&
			!ticketAssigneeKey &&
			(matchingMembers.length === 0 || matchingMembers.some((m) => !m.childSessionId))
		)
			return true;
	}
	return false;
}

export function checkLedgerIsolationSync(
	agentDir: string,
	planId: string | undefined,
	run: { cwd: string; to: string; sessionId: string },
): boolean {
	const safety = inspectPlanStoreSafety(agentDir);
	if (!safety.ok || safety.mode === "sqlite") return false;
	if (safety.mode === "none") return !planId;
	const ledger = asRec(
		readJsonBounded(join(agentDir, "pi-bots", "plans-ledger.json"), MAX_LEDGER_FILE_BYTES, []),
	);
	const rawPlans = asRec(ledger?.plans);
	if (!rawPlans) return false;
	const matchingPlanIds = new Set<string>();
	for (const [k, v] of Object.entries(rawPlans)) {
		const p = asRec(v);
		const pid = asStr(p?.planId ?? p?.plan_id) ?? k;
		if (!p || !areSameProjectPathsSync(asStr(p.projectDir ?? p.project_dir) ?? "", run.cwd)) continue;
		if (!planId || pid === planId) matchingPlanIds.add(pid);
	}
	if (planId && !matchingPlanIds.has(planId)) return false;
	if (matchingPlanIds.size === 0) return true;
	const runTo = normKey(run.to);
	const isolatedTicketIds = new Set<string>();
	const isolatedAssigneeKeys = new Set<string>();
	for (const item of Array.isArray(ledger?.tickets) ? ledger.tickets : []) {
		const t = asRec(item);
		const pid = asStr(t?.planId ?? t?.plan_id);
		if (!t || !pid || !matchingPlanIds.has(pid) || asStr(t.status) === "done" || !isMarkedIsolated(t))
			continue;
		for (const tid of collectStringCandidates(t.ticketId, t.id, t.ticket_id))
			isolatedTicketIds.add(normKey(tid));
		const assignees = collectStringCandidates(t.assigneeBotId, t.botId, t.assignee_bot_id).map(normKey);
		for (const a of assignees) isolatedAssigneeKeys.add(a);
		const sids = collectStringCandidates(t.childSessionId, t.child_session_id);
		if (
			sids.includes(run.sessionId) ||
			assignees.includes(runTo) ||
			(Boolean(planId) && assignees.length === 0)
		)
			return false;
	}
	for (const item of Array.isArray(ledger?.members) ? ledger.members : []) {
		const m = asRec(item);
		const pid = asStr(m?.planId ?? m?.plan_id);
		if (!m || !pid || !matchingPlanIds.has(pid)) continue;
		const tids = collectStringCandidates(m.currentTicketId, m.current_ticket_id).map(normKey);
		const memberIds = collectStringCandidates(m.memberId, m.member_id).map(normKey);
		if (
			!isMarkedIsolated(m) &&
			!tids.some((id) => isolatedTicketIds.has(id)) &&
			!memberIds.some((id) => isolatedAssigneeKeys.has(id))
		)
			continue;
		const sids = collectStringCandidates(m.childSessionId, m.child_session_id);
		const ids = collectStringCandidates(m.memberId, m.member_id, m.presetBotId, m.preset_bot_id).map(normKey);
		if (sids.includes(run.sessionId) || ids.includes(runTo)) return false;
	}
	return true;
}

export function checkRunPlanIsolationSync(
	agentDir: string | undefined,
	planId: string | undefined,
	run: { cwd: string; to: string; sessionId: string },
	scope?: PlanIsolationScope,
): { allowed: boolean; displayName?: string } {
	if (scope?.plansFailed) return { allowed: false };
	if (scope?.plansLoaded) {
		const opts = { isolatedSessionIds: scope.isolatedSessionIds, strictUnassigned: Boolean(planId) };
		if (planId) {
			const plan = scope.plans?.find(
				(p) => p.planId === planId && Boolean(p.projectDir && areSameProjectPathsSync(p.projectDir, run.cwd)),
			);
			if (!plan || isRunIsolatedInPlan(plan, run, opts)) return { allowed: false };
			return { allowed: true, displayName: resolveMemberDisplayName(plan, run) };
		}
		if (scope.isolatedSessionIds?.has(run.sessionId)) return { allowed: false };
		let displayName: string | undefined;
		for (const plan of scope.plans ?? []) {
			if (!plan.projectDir || !areSameProjectPathsSync(plan.projectDir, run.cwd)) continue;
			if (isRunIsolatedInPlan(plan, run, opts)) return { allowed: false };
			displayName = displayName ?? resolveMemberDisplayName(plan, run);
		}
		return { allowed: true, displayName };
	}
	if (!agentDir) return { allowed: !planId };
	if (!planId && !hasPlanStoreFiles(agentDir)) return { allowed: true };
	return { allowed: checkLedgerIsolationSync(agentDir, planId, run) };
}
