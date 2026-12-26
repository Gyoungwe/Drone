import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { loadPiBotsStoreSync, type PiBotsStoreReadDiagnostic } from "../extensions/pi-bots-bridge";
import { createLogger } from "../log";
import { areSameProjectPathsSync } from "../project/project-path";
import type { ChatMessage, SubagentHandoffSnapshot } from "./client-types";
import { isMarkedIsolated } from "./handlers/research-plans-board-project";
import { sanitizeErrorMessage } from "./hardening";
import { checkRunPlanIsolationSync, hasPlanStoreFiles, type PlanIsolationScope } from "./receipt-isolation";
import { formatSubagentTaskSummary, resolveSubagentRoleName } from "./subagent-snapshot";

const log = createLogger("handoff-reconcile");
export const MAX_RUNS_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_HANDOFF_FILE_BYTES = 512 * 1024;

export interface ReconcileDiagnostic {
	readonly code: "index_too_large" | "read_failed";
	readonly filePath: string;
	readonly sizeBytes?: number;
	readonly maxBytes: number;
	readonly excessBytes?: number;
	readonly recommendation: string;
}

export interface ReconcileHandoffsResult {
	readonly reconciledCount: number;
	readonly diagnostics: readonly ReconcileDiagnostic[];
}

interface PersistedRun {
	parentSessionId?: string;
	cwd?: string;
	to?: string;
	planId?: string;
	readonly runId?: string;
	readonly sessionId: string;
	readonly state:
		| "queued"
		| "running"
		| "stalled"
		| "parked"
		| "needs_input"
		| "paused"
		| "finished"
		| "cancelled";
	readonly status?: string;
	readonly outcome?: string;
	readonly revision: number;
	readonly activitySeq?: number;
	readonly stalledSince?: string;
	readonly verdict?: string;
	readonly handoffId?: string;
	readonly summary?: string;
	readonly stepCount?: number;
	readonly startedAt?: string;
	readonly finishedAt?: string;
	readonly lastActivityAt?: string;
	readonly updatedAt?: string;
}

interface PersistedHandoff {
	readonly runId?: string;
	readonly verdict?: string;
	readonly summary?: string;
	readonly blockingReason?: string;
	readonly elapsedMs?: number;
	readonly stepCount?: number;
	readonly artifacts?: readonly unknown[];
	readonly checksRun?: readonly { readonly status?: unknown }[];
}

function cleanSummary(text: string): string {
	return sanitizeErrorMessage(text)
		.replaceAll(/[\r\n\0]/g, " ")
		.replaceAll(/(?:[A-Za-z]:[\\/]|\/(?:Users|home|private|tmp)\/)[^\s]+/gi, "[本地路径]")
		.slice(0, 160);
}

function normalizeDiagPath(filePath: string, agentDir: string): string {
	try {
		const realBase = realpathSync.native(agentDir);
		const rel = relative(realBase, filePath);
		if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return join(agentDir, rel);
	} catch {
		// Fall back to the reported path when agentDir cannot be resolved.
	}
	return filePath;
}

function appendStoreDiagnostics(
	storeDiagnostics: readonly PiBotsStoreReadDiagnostic[],
	diagnostics: ReconcileDiagnostic[],
	agentDir: string,
): void {
	for (const d of storeDiagnostics) {
		const filePath = normalizeDiagPath(d.filePath, agentDir);
		if (d.code === "file_too_large") {
			const excessBytes = d.sizeBytes !== undefined ? Math.max(0, d.sizeBytes - d.maxBytes) : undefined;
			const diag: ReconcileDiagnostic = {
				code: "index_too_large",
				filePath,
				...(d.sizeBytes !== undefined ? { sizeBytes: d.sizeBytes } : {}),
				maxBytes: d.maxBytes,
				...(excessBytes !== undefined ? { excessBytes } : {}),
				recommendation: `Archive or prune ${filePath} (exceeds ${d.maxBytes} bytes${excessBytes !== undefined ? ` by ${excessBytes} bytes` : ""}) and retry reconciliation.`,
			};
			diagnostics.push(diag);
			log.warn("pi-bots index exceeds reconciliation size limit", diag);
		} else {
			const diag: ReconcileDiagnostic = {
				code: "read_failed",
				filePath,
				maxBytes: d.maxBytes,
				recommendation: `Inspect or repair ${filePath}: ${sanitizeErrorMessage(d.message).slice(0, 160)}`,
			};
			diagnostics.push(diag);
			log.warn("pi-bots index reconciliation read failed", diag);
		}
	}
}

const RUN_STATES = new Set<PersistedRun["state"]>([
	"queued",
	"running",
	"stalled",
	"parked",
	"needs_input",
	"paused",
	"finished",
	"cancelled",
]);

function normalizeRunState(rawState: unknown, rawStatus: unknown): PersistedRun["state"] {
	if (typeof rawState === "string" && RUN_STATES.has(rawState as PersistedRun["state"])) {
		return rawState as PersistedRun["state"];
	}
	if (rawStatus === "aborted") return "cancelled";
	if (rawStatus === "completed" || rawStatus === "failed") return "finished";
	return "running";
}

function parseRunRecord(value: unknown): PersistedRun | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (isMarkedIsolated(raw) || typeof raw.sessionId !== "string" || !raw.sessionId) return undefined;
	return {
		parentSessionId: typeof raw.parentSessionId === "string" ? raw.parentSessionId : undefined,
		cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
		to: typeof raw.to === "string" ? raw.to : undefined,
		planId: typeof raw.planId === "string" ? raw.planId : undefined,
		runId: typeof raw.runId === "string" ? raw.runId : undefined,
		sessionId: raw.sessionId,
		state: normalizeRunState(raw.state, raw.status),
		status: typeof raw.status === "string" ? raw.status : undefined,
		outcome: typeof raw.outcome === "string" ? raw.outcome : undefined,
		revision: typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) ? raw.revision : 0,
		activitySeq:
			typeof raw.activitySeq === "number" && Number.isSafeInteger(raw.activitySeq) && raw.activitySeq >= 0
				? raw.activitySeq
				: undefined,
		stalledSince: typeof raw.stalledSince === "string" && raw.stalledSince ? raw.stalledSince : undefined,
		verdict: typeof raw.verdict === "string" ? raw.verdict : undefined,
		handoffId: typeof raw.handoffId === "string" && raw.handoffId ? raw.handoffId : undefined,
		summary: typeof raw.summary === "string" ? raw.summary : undefined,
		stepCount:
			typeof raw.stepCount === "number" && Number.isFinite(raw.stepCount) ? raw.stepCount : undefined,
		startedAt: typeof raw.startedAt === "string" ? raw.startedAt : undefined,
		finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
		lastActivityAt: typeof raw.lastActivityAt === "string" ? raw.lastActivityAt : undefined,
		updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
	};
}

function runFreshnessMs(run: PersistedRun): number {
	const raw = run.updatedAt ?? run.finishedAt ?? run.lastActivityAt ?? run.startedAt;
	if (!raw) return 0;
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) ? parsed : 0;
}

function isNewerRun(candidate: PersistedRun, existing: PersistedRun): boolean {
	if (candidate.revision !== existing.revision) return candidate.revision > existing.revision;
	const candSeq = candidate.activitySeq ?? 0;
	const prevSeq = existing.activitySeq ?? 0;
	if (candSeq !== prevSeq) return candSeq > prevSeq;
	return runFreshnessMs(candidate) > runFreshnessMs(existing);
}

function loadLatestRunsBySession(
	agentDir: string,
	targetSessionIds: ReadonlySet<string>,
	diagnostics: ReconcileDiagnostic[],
	extensionRoots?: readonly string[],
): Map<string, PersistedRun> {
	const result = new Map<string, PersistedRun>();
	const store = loadPiBotsStoreSync(extensionRoots);
	if (!store) return result;
	const ledger = store.readRunsLedger(agentDir, {
		maxBytes: MAX_RUNS_FILE_BYTES,
		sessionIds: targetSessionIds,
	});
	appendStoreDiagnostics(ledger.diagnostics, diagnostics, agentDir);
	for (const entry of ledger.runs) {
		const record = parseRunRecord(entry);
		if (!record || !targetSessionIds.has(record.sessionId)) continue;
		const prev = result.get(record.sessionId);
		if (!prev || isNewerRun(record, prev)) result.set(record.sessionId, record);
	}
	return result;
}

function readPersistedHandoff(
	agentDir: string,
	handoffId: string,
	diagnostics: ReconcileDiagnostic[],
	runId?: string,
	extensionRoots?: readonly string[],
): { handoff?: PersistedHandoff; isolated?: boolean } {
	const store = loadPiBotsStoreSync(extensionRoots);
	if (!store) return {};
	const res = store.readHandoffLedgerEntry(agentDir, handoffId, {
		maxBytes: MAX_HANDOFF_FILE_BYTES,
		...(runId ? { expectedRunId: runId } : {}),
	});
	appendStoreDiagnostics(res.diagnostics, diagnostics, agentDir);
	if (res.isolated) return { isolated: true };
	const raw = res.handoff as Record<string, unknown> | undefined;
	if (!raw) return {};
	if (isMarkedIsolated(raw)) return { isolated: true };
	if (runId && typeof raw.runId === "string" && raw.runId !== runId) return {};
	return {
		handoff: {
			runId: typeof raw.runId === "string" ? raw.runId : undefined,
			verdict: typeof raw.verdict === "string" ? raw.verdict : undefined,
			summary: typeof raw.summary === "string" ? raw.summary : undefined,
			blockingReason: typeof raw.blockingReason === "string" ? raw.blockingReason : undefined,
			elapsedMs:
				typeof raw.elapsedMs === "number" && Number.isFinite(raw.elapsedMs) && raw.elapsedMs >= 0
					? raw.elapsedMs
					: undefined,
			stepCount:
				typeof raw.stepCount === "number" && Number.isFinite(raw.stepCount) ? raw.stepCount : undefined,
			artifacts: Array.isArray(raw.artifacts) ? raw.artifacts : undefined,
			checksRun: Array.isArray(raw.checksRun)
				? raw.checksRun.filter((c): c is { status?: unknown } => Boolean(c) && typeof c === "object")
				: undefined,
		},
	};
}

function mapRunStatus(run: PersistedRun): SubagentHandoffSnapshot["status"] {
	if (run.state === "cancelled" || run.outcome === "cancelled") return "failed";
	if (
		run.state === "needs_input" ||
		run.state === "paused" ||
		run.state === "parked" ||
		run.state === "stalled" ||
		run.stalledSince ||
		run.outcome === "blocked"
	)
		return "blocked";
	if (run.state === "finished") {
		if (
			run.outcome === "failed" ||
			run.outcome === "stopped_without_report" ||
			(!run.outcome && run.status === "failed")
		) {
			return "failed";
		}
		return "completed";
	}
	return "running";
}

function computeDurationMs(run: PersistedRun, handoff?: PersistedHandoff): number | undefined {
	if (handoff?.elapsedMs !== undefined) return handoff.elapsedMs;
	if (!run.startedAt || !run.finishedAt) return undefined;
	const start = Date.parse(run.startedAt);
	const end = Date.parse(run.finishedAt);
	return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : undefined;
}

function needsReconcile(snapshot: SubagentHandoffSnapshot): boolean {
	return snapshot.status === "running" || snapshot.status === "blocked" || !snapshot.summary.trim();
}

function shouldApplyRun(run: PersistedRun, current: SubagentHandoffSnapshot): boolean {
	const settled = (run.state !== "queued" && run.state !== "running") || Boolean(run.stalledSince);
	const higherRevision =
		typeof current.revision === "number" ? run.revision > current.revision : run.revision > 0;
	return settled || higherRevision;
}

function mergeSnapshot(
	current: SubagentHandoffSnapshot,
	run: PersistedRun,
	handoff?: PersistedHandoff,
): SubagentHandoffSnapshot {
	const status = mapRunStatus(run);
	const rawSummary =
		handoff?.summary || run.summary || (status === "blocked" ? handoff?.blockingReason : undefined);
	const summary = rawSummary?.trim() ? cleanSummary(rawSummary) : current.summary;
	const verdict = handoff?.verdict ?? run.verdict ?? current.verdict;
	const durationMs = current.durationMs ?? computeDurationMs(run, handoff);
	const checkCount = handoff?.checksRun ? handoff.checksRun.length : current.checkCount;
	const failedChecks = handoff?.checksRun
		? handoff.checksRun.filter((check) => check.status === "failed").length
		: current.failedChecks;
	const roleName = resolveSubagentRoleName(current.botId, current.roleName ?? current.title);
	const task = current.task?.trim() || formatSubagentTaskSummary(summary);
	const startedAt =
		current.startedAt ??
		(run.startedAt && Number.isFinite(Date.parse(run.startedAt)) ? Date.parse(run.startedAt) : undefined);
	return {
		...current,
		roleName,
		title: roleName,
		...(task ? { task } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
		status,
		summary,
		verdict,
		revision: run.revision,
		readOnly: status !== "running" ? true : current.readOnly,
		artifactCount: handoff?.artifacts ? handoff.artifacts.length : current.artifactCount,
		checkCount,
		failedChecks,
		stepCount: current.stepCount || handoff?.stepCount || run.stepCount || 0,
		...(durationMs !== undefined ? { durationMs } : {}),
	};
}

/** Reconcile stale in-flight subagent handoff snapshots against settled pi-bots store records. */
export function reconcilePersistedHandoffs(
	rows: ChatMessage[],
	agentDir?: string,
	scope?: PlanIsolationScope,
): ReconcileHandoffsResult {
	const diagnostics: ReconcileDiagnostic[] = [];
	if (!agentDir || scope?.plansFailed) return { reconciledCount: 0, diagnostics };
	const targets = new Set<string>();
	for (const row of rows) {
		const handoff = row.subagentHandoff;
		if (handoff && needsReconcile(handoff)) targets.add(handoff.childSessionId);
	}
	if (targets.size === 0) return { reconciledCount: 0, diagnostics };
	const roots = scope?.extensionRoots;
	const runsBySession = loadLatestRunsBySession(agentDir, targets, diagnostics, roots);
	if (runsBySession.size === 0) return { reconciledCount: 0, diagnostics };
	const hasPlans = hasPlanStoreFiles(agentDir, roots);
	let reconciledCount = 0;
	for (const row of rows) {
		const current = row.subagentHandoff;
		const run = current && needsReconcile(current) ? runsBySession.get(current.childSessionId) : undefined;
		if (!current || !run) continue;
		if (
			scope &&
			(run.parentSessionId !== scope.sessionId ||
				!run.cwd ||
				!areSameProjectPathsSync(run.cwd, scope.cwd) ||
				(current.runId && current.runId !== run.runId))
		)
			continue;
		const isolationRun = run.cwd
			? { cwd: run.cwd, to: run.to ?? current.botId ?? "", sessionId: run.sessionId }
			: undefined;
		if (
			(scope || hasPlans || run.planId) &&
			(!isolationRun || !checkRunPlanIsolationSync(agentDir, run.planId, isolationRun, scope, roots).allowed)
		)
			continue;
		if (!shouldApplyRun(run, current)) continue;
		const res = run.handoffId
			? readPersistedHandoff(agentDir, run.handoffId, diagnostics, run.runId, roots)
			: undefined;
		if (res?.isolated) continue;
		row.subagentHandoff = mergeSnapshot(current, run, res?.handoff);
		reconciledCount += 1;
	}
	return { reconciledCount, diagnostics };
}
