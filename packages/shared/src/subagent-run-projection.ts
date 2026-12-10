import type { SubagentRunData, SubagentRunVerdict } from "./subagent";
import {
	asRecord,
	briefProjection,
	mergeActivities,
	nonEmpty,
	type RecordValue,
	reviewFiles,
	safeActivity,
} from "./subagent-activity-values";

function statusOf(raw: RecordValue, error?: string): SubagentRunData["status"] {
	if (raw.status === "running" || raw.status === "active") return "running";
	if (
		raw.status === "failed" ||
		raw.status === "error" ||
		error ||
		(typeof raw.exitCode === "number" && raw.exitCode !== 0)
	)
		return "error";
	return "done";
}

function verdictOf(value: unknown): SubagentRunVerdict | undefined {
	return value === "pass" ||
		value === "revise" ||
		value === "fail" ||
		value === "issue" ||
		value === "blocked"
		? value
		: undefined;
}

function supervisorRequestOf(value: unknown): SubagentRunData["supervisorRequest"] {
	if (value === null) return null;
	const raw = asRecord(value);
	if (!raw || typeof raw.id !== "string" || typeof raw.message !== "string") return undefined;
	if (
		raw.reason !== "need_decision" &&
		raw.reason !== "interview_request" &&
		raw.reason !== "progress_update"
	)
		return undefined;
	return { id: raw.id, reason: raw.reason, message: raw.message, expectsReply: raw.expectsReply === true };
}

function agentOf(raw: RecordValue, fallback?: string): string | undefined {
	return nonEmpty(raw.bot) ?? nonEmpty(raw.agent) ?? nonEmpty(raw.to) ?? fallback;
}

function activityFields(raw: RecordValue): Partial<SubagentRunData> {
	const activity = safeActivity(raw.activity);
	const recentActivities = mergeActivities([
		...(Array.isArray(raw.recentActivities) ? raw.recentActivities : []),
		...(activity ? [activity] : []),
	]);
	const occurredAt = activity?.occurredAt ?? recentActivities?.at(-1)?.occurredAt;
	return {
		...(activity ? { activity } : {}),
		...(recentActivities ? { recentActivities } : {}),
		...((nonEmpty(raw.lastActivityAt) ?? occurredAt)
			? { lastActivityAt: nonEmpty(raw.lastActivityAt) ?? occurredAt }
			: {}),
	};
}

function taskFields(
	raw: RecordValue,
	root: RecordValue,
	brief: RecordValue | undefined,
): Partial<SubagentRunData> {
	const projectedBrief = briefProjection(raw.brief ?? root.brief);
	const task = nonEmpty(raw.task) ?? nonEmpty(projectedBrief?.goal) ?? nonEmpty(raw.playbook);
	const files = reviewFiles(
		raw.reviewFiles ??
			raw.review_files ??
			brief?.reviewFiles ??
			brief?.reviewedFiles ??
			root.reviewFiles ??
			root.review_files,
	);
	return {
		...(task ? { task } : {}),
		...(projectedBrief ? { brief: projectedBrief } : {}),
		...(files ? { reviewFiles: files } : {}),
	};
}

function locationFields(raw: RecordValue): Partial<SubagentRunData> {
	return {
		...(nonEmpty(raw.runId) ? { runId: nonEmpty(raw.runId) } : {}),
		...(nonEmpty(raw.from) ? { from: nonEmpty(raw.from) } : {}),
		...(nonEmpty(raw.to) ? { to: nonEmpty(raw.to) } : {}),
		...(nonEmpty(raw.sessionId) ? { sessionId: nonEmpty(raw.sessionId) } : {}),
		...(typeof raw.parentSessionId === "string" ? { parentSessionId: raw.parentSessionId } : {}),
		...(typeof raw.parentRunId === "string" ? { parentRunId: raw.parentRunId } : {}),
		...(typeof raw.round === "number" ? { round: raw.round } : {}),
		...(typeof raw.attempt === "number" ? { attempt: raw.attempt } : {}),
	};
}

function usageTokens(raw: RecordValue): number | undefined {
	const usage = asRecord(raw.usage);
	const usageTotal = asRecord(usage?.totalTokens);
	const progress = asRecord(raw.progressSummary);
	const totalTokens = asRecord(raw.totalTokens);
	return (
		(typeof usageTotal?.tokens === "number" ? usageTotal.tokens : undefined) ??
		(typeof usage?.tokens === "number" ? usage.tokens : undefined) ??
		(typeof usage?.input === "number" && typeof usage.output === "number"
			? usage.input + usage.output
			: undefined) ??
		(typeof progress?.tokens === "number" ? progress.tokens : undefined) ??
		(typeof totalTokens?.tokens === "number" ? totalTokens.tokens : undefined)
	);
}

function runtimeFields(raw: RecordValue, error?: string): Partial<SubagentRunData> {
	const tokenCount = usageTokens(raw);
	return {
		...(typeof raw.startedAt === "string" || typeof raw.startedAt === "number"
			? { startedAt: raw.startedAt }
			: {}),
		...(typeof raw.durationMs === "number" ? { durationMs: raw.durationMs } : {}),
		...(typeof raw.stepCount === "number" ? { stepCount: raw.stepCount } : {}),
		...(nonEmpty(raw.currentAction) ? { currentAction: nonEmpty(raw.currentAction) } : {}),
		...(nonEmpty(raw.currentTool) ? { currentTool: nonEmpty(raw.currentTool) } : {}),
		...(typeof raw.lastSteerAt === "number" ? { lastSteerAt: raw.lastSteerAt } : {}),
		...(typeof raw.exitCode === "number" ? { exitCode: raw.exitCode } : {}),
		...(nonEmpty(raw.statusPhase) ? { statusPhase: nonEmpty(raw.statusPhase) } : {}),
		...(error
			? { statusText: error }
			: nonEmpty(raw.statusText)
				? { statusText: nonEmpty(raw.statusText) }
				: {}),
		...(nonEmpty(raw.model) ? { model: nonEmpty(raw.model) } : {}),
		...(typeof raw.tokens === "number"
			? { tokens: raw.tokens }
			: tokenCount !== undefined
				? { tokens: tokenCount }
				: {}),
		...(supervisorRequestOf(raw.supervisorRequest) !== undefined
			? { supervisorRequest: supervisorRequestOf(raw.supervisorRequest) }
			: {}),
	};
}

function resultFields(raw: RecordValue, root: RecordValue): Partial<SubagentRunData> {
	const handoff = asRecord(raw.handoff) ?? asRecord(root.handoff);
	const report = asRecord(raw.report) ?? asRecord(asRecord(handoff?.report));
	const pathData = asRecord(raw.artifactPaths ?? root.artifactPaths);
	const rawPaths = raw.artifactPaths ?? root.artifactPaths;
	const artifactPaths = Array.isArray(rawPaths)
		? rawPaths.filter((entry): entry is string => typeof entry === "string").slice(0, 20)
		: pathData
			? Object.values(pathData)
					.filter((entry): entry is string => typeof entry === "string")
					.slice(0, 20)
			: undefined;
	const summary =
		nonEmpty(raw.summary) ??
		nonEmpty(raw.output) ??
		nonEmpty(raw.result) ??
		nonEmpty(report?.summary) ??
		nonEmpty(handoff?.summary) ??
		nonEmpty(raw.text);
	const verdict = verdictOf(raw.verdict ?? report?.verdict ?? handoff?.verdict);
	const blockingCount = raw.blockingCount ?? report?.blockingCount ?? handoff?.blockingCount;
	const handoffId = nonEmpty(raw.handoffId) ?? nonEmpty(handoff?.id) ?? nonEmpty(root.handoffId);
	return {
		...(summary ? { summary } : {}),
		...(artifactPaths ? { artifactPaths } : {}),
		...(handoffId ? { handoffId } : {}),
		...(verdict ? { verdict } : {}),
		...(typeof blockingCount === "number" ? { blockingCount } : {}),
		...(Array.isArray(raw.artifactRefs)
			? {
					artifactRefs: raw.artifactRefs
						.filter((entry): entry is string => typeof entry === "string")
						.slice(0, 8),
				}
			: {}),
		...(Array.isArray(raw.evidenceRefs)
			? {
					evidenceRefs: raw.evidenceRefs
						.filter((entry): entry is string => typeof entry === "string")
						.slice(0, 8),
				}
			: {}),
		...((nonEmpty(raw.sessionFile) ?? nonEmpty(pathData?.jsonlPath))
			? { sessionFile: nonEmpty(raw.sessionFile) ?? nonEmpty(pathData?.jsonlPath) }
			: nonEmpty(pathData?.outputPath)?.endsWith(".jsonl")
				? { sessionFile: nonEmpty(pathData?.outputPath) }
				: {}),
		...(nonEmpty(asRecord(root.artifacts)?.dir)
			? { artifactsDir: nonEmpty(asRecord(root.artifacts)?.dir) }
			: {}),
	};
}

export function projectSubagentRun(
	value: unknown,
	fallbackAgent?: string,
	root: RecordValue = {},
): SubagentRunData | undefined {
	const raw = asRecord(value);
	if (!raw) return undefined;
	const agent = agentOf(raw, fallbackAgent) ?? (hasRunPayload(raw) ? "subagent" : undefined);
	if (!agent) return undefined;
	const error = nonEmpty(raw.error);
	const brief = asRecord(raw.handoff) ?? asRecord(root.handoff);
	return {
		agent,
		status: statusOf(raw, error),
		...runtimeFields(raw, error),
		...locationFields(raw),
		...taskFields(raw, root, brief),
		...activityFields(raw),
		...resultFields(raw, root),
	};
}

function hasRunPayload(raw: RecordValue): boolean {
	return Boolean(
		nonEmpty(raw.runId) ||
			raw.activity ||
			(Array.isArray(raw.recentActivities) && raw.recentActivities.length > 0) ||
			nonEmpty(raw.task) ||
			nonEmpty(raw.currentAction) ||
			typeof raw.stepCount === "number",
	);
}
