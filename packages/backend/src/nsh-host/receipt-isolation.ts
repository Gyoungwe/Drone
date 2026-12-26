import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { ResearchPlanSnapshot } from "@gyoungwe/drone-contracts/nsh-protocol";
import { loadPiBotsStoreSync, type PiBotsStoreBridge } from "../extensions/pi-bots-bridge";
import { areSameProjectPathsSync } from "../project/project-path";
import { stripBoardControlChars } from "./handlers/research-plans-board-project";
import { adaptProjectedPlanBoard } from "./handlers/research-plans-project";

const normKey = (raw: string): string => stripBoardControlChars(raw).trim().toLowerCase();

export interface PlanIsolationIndex {
	readonly ok: boolean;
	readonly plans: readonly ResearchPlanSnapshot[];
	readonly isolatedSessionIds: ReadonlySet<string>;
	readonly isolatedAssigneeKeysByPlan?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface PlanIsolationScope {
	readonly sessionId: string;
	readonly cwd: string;
	readonly extensionRoots?: readonly string[];
	readonly plansLoaded?: boolean;
	readonly plansFailed?: boolean;
	readonly plans?: readonly ResearchPlanSnapshot[];
	readonly isolatedSessionIds?: ReadonlySet<string>;
	readonly isolatedAssigneeKeysByPlan?: ReadonlyMap<string, ReadonlySet<string>>;
}

function matchesAssigneeKey(assigneeKey: string, runTo: string): boolean {
	return Boolean(runTo) && (assigneeKey === runTo || assigneeKey.startsWith(`${runTo}:`));
}

function hasIsolatedAssignee(
	isolatedAssigneeKeysByPlan: ReadonlyMap<string, ReadonlySet<string>> | undefined,
	planId: string,
	runTo: string,
): boolean {
	const keys = isolatedAssigneeKeysByPlan?.get(planId);
	if (!keys || !runTo) return false;
	for (const key of keys) if (matchesAssigneeKey(key, runTo)) return true;
	return false;
}

function entryExistsNoFollow(filePath: string): boolean {
	return Boolean(lstatSync(filePath, { throwIfNoEntry: false }));
}

function canonicalizeSafeProjectCwd(cwd: string, store: PiBotsStoreBridge): string | null {
	if (typeof cwd !== "string" || hasControlChar(cwd)) return null;
	const trimmed = cwd.trim();
	if (!trimmed || !isAbsolute(trimmed)) return null;
	const leaf = resolve(trimmed);
	let cur = leaf;
	for (;;) {
		const st = lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink()) {
				try {
					realpathSync.native(cur);
				} catch {
					return null;
				}
			}
			if (cur === leaf) {
				try {
					if (!statSync(cur).isDirectory()) return null;
				} catch {
					return null;
				}
			}
			break;
		}
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return store.canonicalizeProjectDirSync(trimmed);
}

function planMatchesRunCwd(plan: ResearchPlanSnapshot, scopeCwd: string, runCwd: string): boolean {
	return areSameProjectPathsSync(plan.projectDir ?? scopeCwd, runCwd);
}

function isStoreBridge(value: unknown): value is PiBotsStoreBridge {
	if (!value || typeof value !== "object") return false;
	const rec = value as Record<string, unknown>;
	return (
		typeof rec.hasPlanStoreFiles === "function" &&
		typeof rec.canonicalizeProjectDirSync === "function" &&
		typeof rec.readIsolatedBlindSessions === "function" &&
		typeof rec.listPlanBoardProjections === "function"
	);
}

export function hasPlanStoreFiles(
	agentDir: string,
	extensionRoots?: readonly string[],
	storeOverride?: Partial<PiBotsStoreBridge>,
): boolean {
	const store = isStoreBridge(storeOverride) ? storeOverride : loadPiBotsStoreSync(extensionRoots);
	if (store) return store.hasPlanStoreFiles(agentDir);
	const baseSt = lstatSync(agentDir, { throwIfNoEntry: false });
	if (baseSt && (baseSt.isSymbolicLink() || !baseSt.isDirectory())) return true;
	if (!baseSt) return false;
	const dir = join(agentDir, "pi-bots");
	const dirSt = lstatSync(dir, { throwIfNoEntry: false });
	if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) return true;
	if (!dirSt) return false;
	return (
		entryExistsNoFollow(join(dir, "plans.sqlite")) ||
		entryExistsNoFollow(join(dir, "plans.sqlite-wal")) ||
		entryExistsNoFollow(join(dir, "plans.sqlite-shm")) ||
		entryExistsNoFollow(join(dir, "plans-ledger.json"))
	);
}

export async function loadPlanIsolationIndex(
	agentDir: string,
	cwd: string,
	extensionRoots?: readonly string[],
	storeOverride?: Partial<PiBotsStoreBridge>,
): Promise<PlanIsolationIndex> {
	const store = isStoreBridge(storeOverride) ? storeOverride : loadPiBotsStoreSync(extensionRoots);
	if (!store) {
		return hasPlanStoreFiles(agentDir, extensionRoots, storeOverride)
			? { ok: false, plans: [], isolatedSessionIds: new Set() }
			: { ok: true, plans: [], isolatedSessionIds: new Set() };
	}
	if (!canonicalizeSafeProjectCwd(cwd, store)) {
		return hasPlanStoreFiles(agentDir, extensionRoots, storeOverride)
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
		isolatedAssigneeKeysByPlan: blind.isolatedAssigneeKeysByPlan,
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
	options?: {
		readonly isolatedSessionIds?: ReadonlySet<string>;
		readonly isolatedAssigneeKeysByPlan?: ReadonlyMap<string, ReadonlySet<string>>;
		readonly strictUnassigned?: boolean;
	},
): boolean {
	if (options?.isolatedSessionIds?.has(run.sessionId)) return true;
	const runTo = normKey(run.to);
	if (hasIsolatedAssignee(options?.isolatedAssigneeKeysByPlan, plan.planId, runTo)) return true;
	const isolatedTickets = plan.tickets.filter((t) => t.blindVisibility === "isolated" && t.status !== "done");
	if (isolatedTickets.length === 0) return false;
	const matchingMembers = (plan.members ?? []).filter(
		(m) =>
			m.childSessionId === run.sessionId ||
			normKey(m.memberId) === runTo ||
			(m.presetBotId ? normKey(m.presetBotId) === runTo : false),
	);
	for (const ticket of isolatedTickets) {
		const ticketIdKey = normKey(ticket.id);
		const ticketAssigneeKey = ticket.assigneeBotId ? normKey(ticket.assigneeBotId) : "";
		if (ticketAssigneeKey && matchesAssigneeKey(ticketAssigneeKey, runTo)) return true;
		if (ticket.childSessionId && ticket.childSessionId === run.sessionId) return true;
		for (const member of matchingMembers) {
			if (member.currentTicketId && normKey(member.currentTicketId) === ticketIdKey) return true;
			if (ticketAssigneeKey && matchesAssigneeKey(ticketAssigneeKey, normKey(member.memberId))) return true;
			if (hasIsolatedAssignee(options?.isolatedAssigneeKeysByPlan, plan.planId, normKey(member.memberId))) {
				return true;
			}
			if (
				member.presetBotId &&
				hasIsolatedAssignee(options?.isolatedAssigneeKeysByPlan, plan.planId, normKey(member.presetBotId))
			) {
				return true;
			}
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
	extensionRoots?: readonly string[],
): boolean {
	const store = loadPiBotsStoreSync(extensionRoots);
	if (!store || !canonicalizeSafeProjectCwd(run.cwd, store)) {
		return !hasPlanStoreFiles(agentDir, extensionRoots) && !planId;
	}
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
		if (hasIsolatedAssignee(blind.isolatedAssigneeKeysByPlan, rawPlan.planId, runTo)) return false;
		const plan = adaptProjectedPlanBoard(rawPlan);
		if (
			isRunIsolatedInPlan(plan, run, {
				isolatedSessionIds: blind.sessionIds,
				isolatedAssigneeKeysByPlan: blind.isolatedAssigneeKeysByPlan,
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
	extensionRoots?: readonly string[],
): { allowed: boolean; displayName?: string } {
	if (scope?.plansFailed) return { allowed: false };
	if (scope?.plansLoaded) {
		const opts = {
			isolatedSessionIds: scope.isolatedSessionIds,
			isolatedAssigneeKeysByPlan: scope.isolatedAssigneeKeysByPlan,
			strictUnassigned: Boolean(planId),
		};
		if (planId) {
			const plan = scope.plans?.find((p) => p.planId === planId && planMatchesRunCwd(p, scope.cwd, run.cwd));
			if (!plan || isRunIsolatedInPlan(plan, run, opts)) return { allowed: false };
			return { allowed: true, displayName: resolveMemberDisplayName(plan, run) };
		}
		if (scope.isolatedSessionIds?.has(run.sessionId)) return { allowed: false };
		let displayName: string | undefined;
		for (const plan of scope.plans ?? []) {
			if (!planMatchesRunCwd(plan, scope.cwd, run.cwd)) continue;
			if (isRunIsolatedInPlan(plan, run, opts)) return { allowed: false };
			displayName = displayName ?? resolveMemberDisplayName(plan, run);
		}
		return { allowed: true, displayName };
	}
	if (!agentDir) return { allowed: !planId };
	const roots = extensionRoots ?? scope?.extensionRoots;
	if (!planId && !hasPlanStoreFiles(agentDir, roots)) return { allowed: true };
	return { allowed: checkLedgerIsolationSync(agentDir, planId, run, roots) };
}
