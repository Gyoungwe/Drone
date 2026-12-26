import type { SessionMessage } from "@drone/shared";
import { loadPiBotsStoreSync } from "../extensions/pi-bots-bridge";
import type { PiBotsHandoffRecord, PiBotsRunRecord } from "../extensions/pi-bots-store";
import { areSameProjectPathsSync } from "../project/project-path";
import { dispatchResultEntries, receiptEntries } from "../session/custom-entries";
import type { ChatMessage } from "./client-types";
import { asRec, asStr, isMarkedIsolated } from "./handlers/research-plans-board-project";
import { MAX_HANDOFF_FILE_BYTES, MAX_RUNS_FILE_BYTES } from "./handoff-reconcile";
import { checkRunPlanIsolationSync, hasPlanStoreFiles, loadPlanIsolationIndex } from "./receipt-isolation";
import { mergeReplayedReceipts, projectReceiptRow } from "./receipt-projection";
import { buildReceiptPayload, type ReceiptScope } from "./receipt-store";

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

function readLegacyHandoff(
	agentDir: string,
	handoffId: string,
	run: PiBotsRunRecord,
	extensionRoots?: readonly string[],
): PiBotsHandoffRecord | undefined {
	const store = loadPiBotsStoreSync(extensionRoots);
	if (!store) return undefined;
	const res = store.readHandoffLedgerEntry(agentDir, handoffId, {
		maxBytes: MAX_HANDOFF_FILE_BYTES,
		expectedRunId: run.runId,
	});
	const parsed = asRec(res.handoff);
	if (
		!res.ok ||
		res.isolated ||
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
	extensionRoots?: readonly string[],
): ChatMessage[] {
	const { runIds, uniqueLegacyChildren } = collectReferencedRunKeys(rows, raw);
	if (runIds.size === 0 && uniqueLegacyChildren.size === 0) return [];
	const store = loadPiBotsStoreSync(extensionRoots);
	if (!store) return [];
	const ledger = store.readRunsLedger(agentDir, {
		maxBytes: MAX_RUNS_FILE_BYTES,
		parentSessionId: scope.sessionId,
	});
	if (!ledger.ok) return [];
	const matchedRuns = ledger.runs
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
		const planCheck = checkRunPlanIsolationSync(agentDir, planId, run, scope, extensionRoots);
		if (!planCheck.allowed) continue;
		displayName = planCheck.displayName ?? displayName;
		const handoff = run.handoffId
			? readLegacyHandoff(agentDir, run.handoffId, run, extensionRoots)
			: undefined;
		if (run.handoffId && !handoff) continue;
		const row = projectReceiptRow(
			buildReceiptPayload({
				run,
				handoff,
				verification: "unverified",
				agentDir,
				displayName,
				extensionRoots,
			}),
			scope.sessionId,
			scope.cwd,
		);
		if (row) projected.push(row);
	}
	return projected;
}

/** Preloads plan isolation/member metadata when plan stores exist and receipts need replay. */
export async function preloadReceiptScope(
	agentDir: string | undefined,
	raw: readonly SessionMessage[],
	scope: ReceiptScope,
	extensionRoots?: readonly string[],
): Promise<ReceiptScope> {
	const roots = extensionRoots ?? scope.extensionRoots;
	const base: ReceiptScope = roots ? { ...scope, extensionRoots: roots } : scope;
	if (!agentDir || !hasPlanStoreFiles(agentDir, roots)) return base;
	const needsPlanCheck = raw.some(
		(m) =>
			receiptEntries.has(m) ||
			m.role === "subagent" ||
			dispatchResultEntries.has(m) ||
			(m.role === "assistant" && m.tools?.some((t) => t.name === "subagent")),
	);
	if (!needsPlanCheck) return base;
	const idx = await loadPlanIsolationIndex(agentDir, scope.cwd, roots);
	return idx.ok
		? {
				...base,
				plansLoaded: true,
				plans: idx.plans,
				isolatedSessionIds: idx.isolatedSessionIds,
				isolatedAssigneeKeysByPlan: idx.isolatedAssigneeKeysByPlan,
			}
		: { ...base, plansFailed: true };
}

export function replayReceiptsWithStore(
	rows: ChatMessage[],
	raw: readonly SessionMessage[],
	scope?: ReceiptScope,
	agentDir?: string,
	extensionRoots?: readonly string[],
): ChatMessage[] {
	if (!scope) return rows;
	const roots = extensionRoots ?? scope.extensionRoots;
	const candidates: ChatMessage[] = [];
	const coveredRunIds = new Set<string>();
	for (const m of raw) {
		const row = projectReceiptRow(receiptEntries.get(m), scope.sessionId, scope.cwd);
		const receipt = row?.subagentHandoff?.receipt;
		if (
			row &&
			receipt &&
			checkRunPlanIsolationSync(
				agentDir,
				undefined,
				{ cwd: scope.cwd, to: receipt.botId, sessionId: receipt.childSessionId },
				scope,
				roots,
			).allowed
		) {
			candidates.push(row);
			if (receipt.runId) coveredRunIds.add(receipt.runId);
		}
	}
	if (agentDir) {
		candidates.push(...collectLegacyStoreReceipts(rows, raw, scope, agentDir, coveredRunIds, roots));
	}
	return mergeReplayedReceipts(rows, candidates);
}
