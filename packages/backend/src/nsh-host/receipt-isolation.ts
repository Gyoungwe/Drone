import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { ResearchPlanSnapshot } from "@gyoungwe/drone-contracts/nsh-protocol";
import { loadPiBotsStoreSync } from "../extensions/pi-bots-bridge";
import { areSameProjectPathsSync } from "../project/project-path";
import { stripBoardControlChars } from "./handlers/research-plans-board-project";
import { adaptProjectedPlanBoard } from "./handlers/research-plans-project";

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

export function hasPlanStoreFiles(agentDir: string): boolean {
	const store = loadPiBotsStoreSync();
	if (store) return store.hasPlanStoreFiles(agentDir);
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
	const store = loadPiBotsStoreSync();
	if (!store) {
		return hasPlanStoreFiles(agentDir)
			? { ok: false, plans: [], isolatedSessionIds: new Set() }
			: { ok: true, plans: [], isolatedSessionIds: new Set() };
	}
	const blind = store.readIsolatedBlindSessions(agentDir, { projectDir: cwd });
	if (!blind.ok) return { ok: false, plans: [], isolatedSessionIds: new Set() };
	if (!blind.storageBackend) return { ok: true, plans: [], isolatedSessionIds: new Set() };
	const plansRes = store.listPlanBoardProjections(agentDir, { projectDir: cwd });
	if (!plansRes.ok) return { ok: false, plans: [], isolatedSessionIds: new Set() };
	return {
		ok: true,
		plans: plansRes.plans.map((p) => adaptProjectedPlanBoard(p, blind)),
		isolatedSessionIds: blind.sessionIds,
	};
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
	const store = loadPiBotsStoreSync();
	if (!store) return !hasPlanStoreFiles(agentDir) && !planId;
	const blind = store.readIsolatedBlindSessions(agentDir, {
		projectDir: run.cwd,
		...(planId ? { planIds: [planId] } : {}),
	});
	if (!blind.ok || blind.storageBackend === "sqlite") return false;
	if (!blind.storageBackend) return !planId;
	if (blind.sessionIds.has(run.sessionId)) return false;
	const plansRes = store.listPlanBoardProjections(agentDir, {
		projectDir: run.cwd,
		...(planId ? { planId } : {}),
	});
	if (!plansRes.ok) return false;
	if (planId && plansRes.plans.length === 0) return false;
	if (plansRes.plans.length === 0) return true;
	const runTo = normKey(run.to);
	for (const rawPlan of plansRes.plans) {
		if (blind.isolatedAssigneeKeysByPlan.get(rawPlan.planId)?.has(runTo)) return false;
		const plan = adaptProjectedPlanBoard(rawPlan);
		if (
			isRunIsolatedInPlan(plan, run, {
				isolatedSessionIds: blind.sessionIds,
				strictUnassigned: Boolean(planId),
			})
		) {
			return false;
		}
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
