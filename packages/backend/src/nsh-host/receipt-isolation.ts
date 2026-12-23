import { existsSync, lstatSync, realpathSync } from "node:fs";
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
const normKey = (raw: string): string => stripBoardControlChars(raw).trim().toLowerCase();

export interface PlanIsolationIndex {
	readonly ok: boolean;
	readonly plans: readonly ResearchPlanSnapshot[];
	readonly isolatedSessionIds: ReadonlySet<string>;
}

function collectIsolatedSessionsFromRows(
	tickets: readonly Record<string, unknown>[],
	members: readonly Record<string, unknown>[],
	out: Set<string>,
): void {
	const isolatedTicketIds = new Set<string>();
	for (const row of tickets) {
		const p = parsePayloadJson(row.payload_json);
		if ((asStr(row.status) ?? asStr(p?.status)) === "done") continue;
		if (!isMarkedIsolated(row) && !isMarkedIsolated(p)) continue;
		for (const tid of collectStringCandidates(row.ticket_id, row.ticketId, row.id, p?.ticketId, p?.id))
			isolatedTicketIds.add(normKey(tid));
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
		if (
			!isMarkedIsolated(row) &&
			!isMarkedIsolated(p) &&
			!tids.some((id) => isolatedTicketIds.has(normKey(id)))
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
	if (!storeDir) return new Set();
	const sqlitePath = join(storeDir, "plans.sqlite");
	const st = lstatSync(sqlitePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || !isInsideDir(storeDir, realpathSync(sqlitePath)))
		return null;
	const target =
		existsSync(`${sqlitePath}-wal`) || existsSync(`${sqlitePath}-shm`)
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
			"SELECT ticket_id, status, blind_visibility, child_session_id, payload_json FROM tickets WHERE plan_id = ?",
		);
		const memberStmt = hasMembers
			? db.prepare(
					"SELECT current_ticket_id, child_session_id, payload_json FROM swarm_members WHERE plan_id = ?",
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

function readIsolatedSessionsFromLedger(agentDir: string, planIds: ReadonlySet<string>): Set<string> {
	const sessions = new Set<string>();
	const ledger = asRec(
		readJsonBounded(join(agentDir, "pi-bots", "plans-ledger.json"), MAX_LEDGER_FILE_BYTES, []),
	);
	if (!ledger) return sessions;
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
	return (
		existsSync(join(agentDir, "pi-bots", "plans.sqlite")) ||
		existsSync(join(agentDir, "pi-bots", "plans-ledger.json"))
	);
}

export async function loadPlanIsolationIndex(agentDir: string, cwd: string): Promise<PlanIsolationIndex> {
	const result = await loadAllPlansChecked(agentDir);
	if (!result.ok) return { ok: false, plans: [], isolatedSessionIds: new Set() };
	const plans = result.plans.filter((p) =>
		Boolean(p.projectDir && areSameProjectPathsSync(p.projectDir, cwd)),
	);
	const isoPlans = plans.filter((p) =>
		p.tickets.some((t) => isIsolatedVisibility(t.blindVisibility) && t.status !== "done"),
	);
	if (isoPlans.length === 0) return { ok: true, plans, isolatedSessionIds: new Set() };
	if (existsSync(join(agentDir, "pi-bots", "plans.sqlite"))) {
		const sids = await readIsolatedSessionsFromSqlite(
			agentDir,
			isoPlans.map((p) => p.planId),
		);
		if (!sids) return { ok: false, plans: [], isolatedSessionIds: new Set() };
		return { ok: true, plans, isolatedSessionIds: sids };
	}
	return {
		ok: true,
		plans,
		isolatedSessionIds: readIsolatedSessionsFromLedger(agentDir, new Set(isoPlans.map((p) => p.planId))),
	};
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
	const member = plan.members?.find(
		(m) =>
			m.childSessionId === run.sessionId ||
			normKey(m.memberId) === runTo ||
			(m.presetBotId ? normKey(m.presetBotId) === runTo : false),
	);
	for (const ticket of isolatedTickets) {
		if (ticket.assigneeBotId && normKey(ticket.assigneeBotId) === runTo) return true;
		if (ticket.childSessionId && ticket.childSessionId === run.sessionId) return true;
		if (member?.currentTicketId && normKey(member.currentTicketId) === normKey(ticket.id)) return true;
		if (member && !member.childSessionId && normKey(member.memberId) === runTo) return true;
		if (options?.strictUnassigned !== false && !ticket.assigneeBotId && !member?.childSessionId) return true;
	}
	return false;
}

export function checkLedgerIsolationSync(
	agentDir: string,
	planId: string | undefined,
	run: { cwd: string; to: string; sessionId: string },
): boolean {
	if (existsSync(join(agentDir, "pi-bots", "plans.sqlite"))) return false;
	const ledger = asRec(
		readJsonBounded(join(agentDir, "pi-bots", "plans-ledger.json"), MAX_LEDGER_FILE_BYTES, []),
	);
	const rawPlans = asRec(ledger?.plans);
	if (!rawPlans) return !planId;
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
	for (const item of Array.isArray(ledger?.tickets) ? ledger.tickets : []) {
		const t = asRec(item);
		const pid = asStr(t?.planId ?? t?.plan_id);
		if (!t || !pid || !matchingPlanIds.has(pid) || asStr(t.status) === "done" || !isMarkedIsolated(t))
			continue;
		for (const tid of collectStringCandidates(t.ticketId, t.id, t.ticket_id))
			isolatedTicketIds.add(normKey(tid));
		const assignees = collectStringCandidates(t.assigneeBotId, t.botId, t.assignee_bot_id).map(normKey);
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
		if (!isMarkedIsolated(m) && !tids.some((id) => isolatedTicketIds.has(id))) continue;
		const sids = collectStringCandidates(m.childSessionId, m.child_session_id);
		const ids = collectStringCandidates(m.memberId, m.member_id, m.presetBotId, m.preset_bot_id).map(normKey);
		if (sids.includes(run.sessionId) || ids.includes(runTo)) return false;
	}
	return true;
}
