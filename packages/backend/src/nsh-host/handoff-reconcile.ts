import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../log";
import type { ChatMessage, SubagentHandoffSnapshot } from "./client-types";
import { sanitizeErrorMessage } from "./hardening";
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

function readJsonBounded(filePath: string, maxBytes: number, diagnostics: ReconcileDiagnostic[]): unknown {
	try {
		const st = statSync(filePath);
		if (!st.isFile()) return undefined;
		if (st.size > maxBytes) {
			const diagnostic: ReconcileDiagnostic = {
				code: "index_too_large",
				filePath,
				sizeBytes: st.size,
				maxBytes,
				excessBytes: st.size - maxBytes,
				recommendation: `Archive or prune ${filePath} (exceeds ${maxBytes} bytes by ${st.size - maxBytes} bytes) and retry reconciliation.`,
			};
			diagnostics.push(diagnostic);
			log.warn("pi-bots index exceeds reconciliation size limit", diagnostic);
			return undefined;
		}
		return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

function normalizeRunState(rawState: unknown, rawStatus: unknown): PersistedRun["state"] {
	if (
		rawState === "queued" ||
		rawState === "running" ||
		rawState === "stalled" ||
		rawState === "parked" ||
		rawState === "needs_input" ||
		rawState === "paused" ||
		rawState === "finished" ||
		rawState === "cancelled"
	) {
		return rawState;
	}
	if (rawStatus === "aborted") return "cancelled";
	if (rawStatus === "completed" || rawStatus === "failed") return "finished";
	return "running";
}

function parseRunRecord(value: unknown): PersistedRun | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.sessionId !== "string" || !raw.sessionId) return undefined;
	return {
		runId: typeof raw.runId === "string" ? raw.runId : undefined,
		sessionId: raw.sessionId,
		state: normalizeRunState(raw.state, raw.status),
		status: typeof raw.status === "string" ? raw.status : undefined,
		outcome: typeof raw.outcome === "string" ? raw.outcome : undefined,
		revision: typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) ? raw.revision : 0,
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
	return runFreshnessMs(candidate) > runFreshnessMs(existing);
}

function loadLatestRunsBySession(
	agentDir: string,
	targetSessionIds: ReadonlySet<string>,
	diagnostics: ReconcileDiagnostic[],
): Map<string, PersistedRun> {
	const result = new Map<string, PersistedRun>();
	const parsed = readJsonBounded(join(agentDir, "pi-bots", "runs.json"), MAX_RUNS_FILE_BYTES, diagnostics);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
	const runs = (parsed as { v?: unknown; runs?: unknown }).runs;
	if (!runs || typeof runs !== "object" || Array.isArray(runs)) return result;
	for (const entry of Object.values(runs as Record<string, unknown>)) {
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
): PersistedHandoff | undefined {
	const safeId = handoffId.replaceAll(/[^a-zA-Z0-9_-]/gu, "_");
	if (!safeId) return undefined;
	const parsed = readJsonBounded(
		join(agentDir, "pi-bots", "handoffs", `${safeId}.json`),
		MAX_HANDOFF_FILE_BYTES,
		diagnostics,
	);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const raw = parsed as Record<string, unknown>;
	if (runId && typeof raw.runId === "string" && raw.runId !== runId) return undefined;
	return {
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
	};
}

function mapRunStatus(run: PersistedRun): SubagentHandoffSnapshot["status"] {
	if (run.state === "cancelled" || run.outcome === "cancelled") return "failed";
	if (
		run.state === "needs_input" ||
		run.state === "paused" ||
		run.state === "parked" ||
		run.state === "stalled" ||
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
	const settled =
		run.state === "finished" ||
		run.state === "cancelled" ||
		run.state === "needs_input" ||
		run.state === "paused" ||
		run.state === "parked" ||
		run.state === "stalled";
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
export function reconcilePersistedHandoffs(rows: ChatMessage[], agentDir?: string): ReconcileHandoffsResult {
	const diagnostics: ReconcileDiagnostic[] = [];
	if (!agentDir) return { reconciledCount: 0, diagnostics };
	const targets = new Set<string>();
	for (const row of rows) {
		const handoff = row.subagentHandoff;
		if (handoff && needsReconcile(handoff)) targets.add(handoff.childSessionId);
	}
	if (targets.size === 0) return { reconciledCount: 0, diagnostics };

	const runsBySession = loadLatestRunsBySession(agentDir, targets, diagnostics);
	if (runsBySession.size === 0) return { reconciledCount: 0, diagnostics };

	let reconciledCount = 0;
	for (const row of rows) {
		const current = row.subagentHandoff;
		if (!current || !needsReconcile(current)) continue;
		const run = runsBySession.get(current.childSessionId);
		if (!run || !shouldApplyRun(run, current)) continue;
		const handoff = run.handoffId
			? readPersistedHandoff(agentDir, run.handoffId, diagnostics, run.runId)
			: undefined;
		row.subagentHandoff = mergeSnapshot(current, run, handoff);
		reconciledCount += 1;
	}
	return { reconciledCount, diagnostics };
}
