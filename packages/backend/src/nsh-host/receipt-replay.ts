import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SessionMessage } from "@drone/shared";
import type { PiBotsHandoffRecord, PiBotsRunRecord } from "../extensions/pi-bots-store";
import { areSameProjectPathsSync } from "../project/project-path";
import { dispatchResultEntries, receiptEntries } from "../session/custom-entries";
import type { ChatMessage } from "./client-types";
import { loadAllPlansChecked } from "./handlers/research-plans";
import { asRec, asStr, isMarkedIsolated } from "./handlers/research-plans-board-project";
import { MAX_HANDOFF_FILE_BYTES, MAX_RUNS_FILE_BYTES, readJsonBounded } from "./handoff-reconcile";
import { mergeReplayedReceipts, projectReceiptRow } from "./receipt-projection";
import {
	buildReceiptPayload,
	isRunIsolatedInPlan,
	type ReceiptScope,
	resolveMemberDisplayName,
} from "./receipt-store";

const MAX_LEDGER_FILE_BYTES = 16 * 1024 * 1024;

function collectReferencedRunKeys(rows: readonly ChatMessage[], raw: readonly SessionMessage[]) {
	const runIds = new Set<string>();
	const childCounts = new Map<string, number>();
	const addRun = (value: unknown) => {
		const id = asStr(value);
		if (id) runIds.add(id);
	};
	for (const m of raw) {
		const dispatch = asRec(dispatchResultEntries.get(m));
		if (dispatch) addRun(dispatch.runId);
		if (m.role === "assistant") {
			for (const tool of m.tools ?? []) {
				if (tool.name !== "subagent") continue;
				const details = asRec(tool.details);
				addRun(details?.runId);
				if (Array.isArray(details?.results)) {
					for (const item of details.results) addRun(asRec(item)?.runId);
				}
			}
		}
	}
	for (const row of rows) {
		const handoff = row.subagentHandoff;
		if (!handoff) continue;
		if (handoff.runId) runIds.add(handoff.runId);
		else childCounts.set(handoff.childSessionId, (childCounts.get(handoff.childSessionId) ?? 0) + 1);
	}
	const uniqueLegacyChildren = new Set(
		[...childCounts.entries()].filter(([, count]) => count === 1).map(([childId]) => childId),
	);
	return { runIds, uniqueLegacyChildren };
}

function checkLegacyPlanSync(
	agentDir: string,
	planId: string,
	run: { cwd: string; to: string; sessionId: string },
	scope: ReceiptScope,
): { allowed: boolean; displayName?: string } {
	if (scope.plansLoaded) {
		const plan = scope.plans?.find(
			(p) => p.planId === planId && Boolean(p.projectDir && areSameProjectPathsSync(p.projectDir, run.cwd)),
		);
		if (!plan || isRunIsolatedInPlan(plan, run)) return { allowed: false };
		return { allowed: true, displayName: resolveMemberDisplayName(plan, run) };
	}
	if (existsSync(join(agentDir, "pi-bots", "plans.sqlite"))) return { allowed: false };
	const ledger = asRec(
		readJsonBounded(join(agentDir, "pi-bots", "plans-ledger.json"), MAX_LEDGER_FILE_BYTES, []),
	);
	const rawPlans = asRec(ledger?.plans);
	const rawPlan = rawPlans ? asRec(rawPlans[planId]) : null;
	if (!rawPlan || !areSameProjectPathsSync(asStr(rawPlan.projectDir ?? rawPlan.project_dir) ?? "", run.cwd)) {
		return { allowed: false };
	}
	const tickets = (Array.isArray(ledger?.tickets) ? ledger.tickets : [])
		.map(asRec)
		.filter((t) => asStr(t?.planId ?? t?.plan_id) === planId);
	if (
		tickets.some(
			(t) =>
				t &&
				asStr(t.status) !== "done" &&
				isMarkedIsolated(t) &&
				(!asStr(t.assigneeBotId) ||
					asStr(t.assigneeBotId) === run.to ||
					asStr(t.childSessionId) === run.sessionId),
		)
	) {
		return { allowed: false };
	}
	return { allowed: true };
}

function readLegacyHandoff(
	agentDir: string,
	handoffId: string,
	run: PiBotsRunRecord,
): PiBotsHandoffRecord | undefined {
	const safeId = handoffId.replaceAll(/[^a-zA-Z0-9_-]/gu, "_");
	if (!safeId) return undefined;
	const parsed = asRec(
		readJsonBounded(join(agentDir, "pi-bots", "handoffs", `${safeId}.json`), MAX_HANDOFF_FILE_BYTES, []),
	);
	if (
		!parsed ||
		isMarkedIsolated(parsed) ||
		parsed.id !== handoffId ||
		parsed.runId !== run.runId ||
		parsed.botId !== run.to ||
		(parsed.sessionId && parsed.sessionId !== run.sessionId) ||
		(parsed.dispatchId && parsed.dispatchId !== run.dispatchId)
	) {
		return undefined;
	}
	return parsed as unknown as PiBotsHandoffRecord;
}

function collectLegacyStoreReceipts(
	rows: readonly ChatMessage[],
	raw: readonly SessionMessage[],
	scope: ReceiptScope,
	agentDir: string,
	coveredRunIds: ReadonlySet<string>,
): ChatMessage[] {
	const { runIds, uniqueLegacyChildren } = collectReferencedRunKeys(rows, raw);
	if (runIds.size === 0 && uniqueLegacyChildren.size === 0) return [];
	const parsed = asRec(readJsonBounded(join(agentDir, "pi-bots", "runs.json"), MAX_RUNS_FILE_BYTES, []));
	const runsObj = asRec(parsed?.runs);
	if (!runsObj) return [];
	const matchedRuns = Object.values(runsObj)
		.map(asRec)
		.filter(
			(r): r is Record<string, unknown> =>
				Boolean(r) &&
				!isMarkedIsolated(r) &&
				r?.parentSessionId === scope.sessionId &&
				typeof r.cwd === "string" &&
				areSameProjectPathsSync(r.cwd, scope.cwd) &&
				typeof r.runId === "string" &&
				typeof r.sessionId === "string" &&
				typeof r.to === "string",
		);
	const byChildCount = new Map<string, number>();
	for (const r of matchedRuns) {
		const sid = String(r.sessionId);
		byChildCount.set(sid, (byChildCount.get(sid) ?? 0) + 1);
	}
	const projected: ChatMessage[] = [];
	for (const rawRun of matchedRuns) {
		const run = rawRun as unknown as PiBotsRunRecord;
		if (coveredRunIds.has(run.runId)) continue;
		const byRunId = runIds.has(run.runId);
		const byUniqueChild =
			!byRunId && uniqueLegacyChildren.has(run.sessionId) && byChildCount.get(run.sessionId) === 1;
		if (!byRunId && !byUniqueChild) continue;
		if (run.state !== "finished" && run.state !== "cancelled" && run.outcome !== "blocked") continue;
		let displayName = asStr(rawRun.roleName) ?? asStr(rawRun.displayName);
		const planId = asStr(rawRun.planId);
		if (planId) {
			const planCheck = checkLegacyPlanSync(agentDir, planId, run, scope);
			if (!planCheck.allowed) continue;
			displayName = planCheck.displayName ?? displayName;
		}
		const handoff = run.handoffId ? readLegacyHandoff(agentDir, run.handoffId, run) : undefined;
		if (run.handoffId && !handoff) continue;
		const row = projectReceiptRow(
			buildReceiptPayload({ run, handoff, verification: "unverified", agentDir, displayName }),
			scope.sessionId,
			scope.cwd,
		);
		if (row) projected.push(row);
	}
	return projected;
}

/** Preloads plan isolation/member metadata when SQLite plans exist and legacy receipts need replay. */
export async function preloadReceiptScope(
	agentDir: string | undefined,
	raw: readonly SessionMessage[],
	scope: ReceiptScope,
): Promise<ReceiptScope> {
	if (!agentDir || !existsSync(join(agentDir, "pi-bots", "plans.sqlite"))) return scope;
	const needsPlanCheck = raw.some(
		(m) =>
			m.role === "subagent" ||
			dispatchResultEntries.has(m) ||
			(m.role === "assistant" && m.tools?.some((t) => t.name === "subagent")),
	);
	if (!needsPlanCheck) return scope;
	const res = await loadAllPlansChecked(agentDir);
	return res.ok ? { ...scope, plansLoaded: true, plans: res.plans } : scope;
}

export function replayReceiptsWithStore(
	rows: ChatMessage[],
	raw: readonly SessionMessage[],
	scope?: ReceiptScope,
	agentDir?: string,
): ChatMessage[] {
	if (!scope) return rows;
	const candidates: ChatMessage[] = [];
	const coveredRunIds = new Set<string>();
	for (const m of raw) {
		const row = projectReceiptRow(receiptEntries.get(m), scope.sessionId, scope.cwd);
		if (row) {
			candidates.push(row);
			const runId = row.subagentHandoff?.receipt?.runId;
			if (runId) coveredRunIds.add(runId);
		}
	}
	if (agentDir) {
		candidates.push(...collectLegacyStoreReceipts(rows, raw, scope, agentDir, coveredRunIds));
	}
	return mergeReplayedReceipts(rows, candidates);
}
