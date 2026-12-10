import type {
	SubagentArtifact,
	SubagentCheck,
	SubagentLifecycleState,
	SubagentOutcome,
	SubagentRunData,
	SubagentRunVerdict,
} from "./subagent";
import {
	asRecord,
	boundedText,
	briefProjection,
	mergeActivities,
	nonEmpty,
	type RecordValue,
	reviewFiles,
	safeActivity,
} from "./subagent-activity-values";

function statusOf(raw: RecordValue, error?: string): SubagentRunData["status"] {
	if (raw.lifecycleState === "running" || raw.lifecycleState === "blocked") return "running";
	if (
		raw.lifecycleState === "failed" ||
		raw.lifecycleState === "cancelled" ||
		raw.lifecycleState === "stopped_without_report"
	)
		return "error";
	if (raw.lifecycleState === "completed") return "done";
	if (raw.status === "running" || raw.status === "active") return "running";
	if (
		raw.status === "failed" ||
		raw.status === "error" ||
		raw.status === "aborted" ||
		raw.success === false ||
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
	const id = boundedText(raw?.id, 120);
	const message = boundedText(raw?.message, 2000);
	if (!raw || !id || !message) return undefined;
	if (
		raw.reason !== "need_decision" &&
		raw.reason !== "interview_request" &&
		raw.reason !== "progress_update"
	)
		return undefined;
	return { id, reason: raw.reason, message, expectsReply: raw.expectsReply === true };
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

function latestMessage(
	recentActivities: NonNullable<SubagentRunData["recentActivities"]>,
): string | undefined {
	for (let index = recentActivities.length - 1; index >= 0; index -= 1) {
		const event = recentActivities[index];
		if (event?.kind === "message") return event.text;
	}
	return undefined;
}

function taskFields(
	raw: RecordValue,
	root: RecordValue,
	brief: RecordValue | undefined,
): Partial<SubagentRunData> {
	const projectedBrief = briefProjection(raw.brief ?? root.brief);
	const task =
		boundedText(raw.task, 1200) ?? boundedText(projectedBrief?.goal, 1200) ?? boundedText(raw.playbook, 1200);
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
		...(typeof raw.childSessionId === "string" ? { childSessionId: raw.childSessionId } : {}),
		...(typeof raw.botName === "string" ? { botName: boundedText(raw.botName, 120) } : {}),
		...(Number.isSafeInteger(raw.revision) && (raw.revision as number) >= 0
			? { revision: raw.revision as number }
			: {}),
		...(typeof raw.parentRunId === "string" ? { parentRunId: raw.parentRunId } : {}),
		...(typeof raw.round === "number" ? { round: raw.round } : {}),
		...(typeof raw.attempt === "number" ? { attempt: raw.attempt } : {}),
	};
}

function receiptFields(raw: RecordValue): Partial<SubagentRunData> {
	const lifecycleState: SubagentLifecycleState | undefined =
		raw.lifecycleState === "running" ||
		raw.lifecycleState === "blocked" ||
		raw.lifecycleState === "completed" ||
		raw.lifecycleState === "stopped_without_report" ||
		raw.lifecycleState === "failed" ||
		raw.lifecycleState === "cancelled"
			? raw.lifecycleState
			: undefined;
	const outcome: SubagentOutcome | undefined =
		raw.outcome === "succeeded" ||
		raw.outcome === "blocked" ||
		raw.outcome === "failed" ||
		raw.outcome === "cancelled" ||
		raw.outcome === "stopped_without_report"
			? raw.outcome
			: undefined;
	const artifacts = Array.isArray(raw.artifacts)
		? raw.artifacts.flatMap((value): SubagentArtifact[] => {
				const item = asRecord(value);
				const path = boundedText(item?.path, 1024);
				return path
					? [
							{
								path,
								...(boundedText(item?.kind, 80) ? { kind: boundedText(item?.kind, 80) } : {}),
								...(boundedText(item?.summary, 800) ? { summary: boundedText(item?.summary, 800) } : {}),
							},
						]
					: [];
			})
		: undefined;
	const checksRun = Array.isArray(raw.checksRun)
		? raw.checksRun.flatMap((value): SubagentCheck[] => {
				const item = asRecord(value);
				const name = boundedText(item?.name, 160);
				const status = item?.status;
				return name && (status === "passed" || status === "failed" || status === "skipped")
					? [
							{
								name,
								status,
								...(boundedText(item?.summary, 800) ? { summary: boundedText(item?.summary, 800) } : {}),
							},
						]
					: [];
			})
		: undefined;
	return {
		...(lifecycleState ? { lifecycleState } : {}),
		...(outcome ? { outcome } : {}),
		...(typeof raw.resumable === "boolean" ? { resumable: raw.resumable } : {}),
		...(boundedText(raw.needsInputReason ?? raw.blockingReason, 1200)
			? { needsInputReason: boundedText(raw.needsInputReason ?? raw.blockingReason, 1200) }
			: {}),
		...(artifacts?.length ? { artifacts } : {}),
		...(checksRun?.length ? { checksRun } : {}),
		...(boundedText(raw.reportPath, 1024) ? { reportPath: boundedText(raw.reportPath, 1024) } : {}),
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
	const currentAction = boundedText(raw.currentAction, 400);
	const currentTool = boundedText(raw.currentTool, 120);
	const statusPhase = boundedText(raw.statusPhase, 120);
	const statusText = error ?? boundedText(raw.statusText, 800);
	const model = boundedText(raw.model, 120);
	return {
		...(typeof raw.startedAt === "string" || typeof raw.startedAt === "number"
			? { startedAt: raw.startedAt }
			: {}),
		...(typeof raw.durationMs === "number" ? { durationMs: raw.durationMs } : {}),
		...(typeof raw.stepCount === "number" ? { stepCount: raw.stepCount } : {}),
		...(currentAction ? { currentAction } : {}),
		...(currentTool ? { currentTool } : {}),
		...(typeof raw.lastSteerAt === "number" ? { lastSteerAt: raw.lastSteerAt } : {}),
		...(typeof raw.exitCode === "number" ? { exitCode: raw.exitCode } : {}),
		...(statusPhase ? { statusPhase } : {}),
		...(statusText ? { statusText } : {}),
		...(model ? { model } : {}),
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

function resultFields(
	raw: RecordValue,
	root: RecordValue,
	recentActivities: NonNullable<SubagentRunData["recentActivities"]>,
): Partial<SubagentRunData> {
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
		boundedText(raw.summary, 4000) ??
		boundedText(raw.output, 4000) ??
		boundedText(raw.result, 4000) ??
		boundedText(report?.summary, 4000) ??
		boundedText(handoff?.summary, 4000) ??
		boundedText(raw.text, 4000) ??
		latestMessage(recentActivities);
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
	const error = boundedText(raw.error, 800);
	const brief = asRecord(raw.handoff) ?? asRecord(root.handoff);
	const activity = activityFields(raw);
	return {
		agent,
		status: statusOf(raw, error),
		...runtimeFields(raw, error),
		...locationFields(raw),
		...receiptFields(raw),
		...taskFields(raw, root, brief),
		...activity,
		...resultFields(raw, root, activity.recentActivities ?? []),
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
