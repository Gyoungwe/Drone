import type { SubagentLifecycleEvent } from "../session";
import { extractSubagentRuns, normalizeSubagentLaunchInputs } from "../subagent";
import type { SessionTranscriptState, SubagentRunUi } from "./types";

type Stream = NonNullable<SessionTranscriptState["streaming"]>;

function withoutTool(streaming: Stream, toolCallId: string): Stream {
	const target = streaming.tools.find((tool) => tool.id === toolCallId);
	return {
		...streaming,
		tools: streaming.tools.filter((tool) => tool.id !== toolCallId),
		activity:
			target?.blockIndex == null
				? streaming.activity
				: streaming.activity.filter((item) => item.id !== `c${target.blockIndex}`),
	};
}

export function beginSubagentDispatch(streaming: Stream, toolCallId: string, args: unknown): Stream | null {
	const inputs = normalizeSubagentLaunchInputs(args);
	if (inputs.length === 0) return null;
	const start = streaming.subagentRuns.length;
	const runs: SubagentRunUi[] = inputs.map((input, index) => ({
		key: `${toolCallId}:${index}`,
		agent: input.agent,
		to: input.agent,
		from: "main",
		task: input.task,
		brief: input.brief,
		reviewFiles: input.reviewFiles,
		status: "running",
		startedAt: Date.now(),
	}));
	return {
		...withoutTool(streaming, toolCallId),
		subagentRuns: [...streaming.subagentRuns, ...runs],
		subagentByToolCallId: {
			...streaming.subagentByToolCallId,
			[toolCallId]: { start, count: runs.length },
		},
	};
}

function activityMerge(
	current: Pick<SubagentRunUi, "activity" | "recentActivities">,
	update: Pick<SubagentRunUi, "activity" | "recentActivities">,
): SubagentRunUi["recentActivities"] {
	const byIdentity = new Map<string, NonNullable<SubagentRunUi["activity"]>>();
	for (const event of [
		...(current.recentActivities ?? []),
		...(current.activity ? [current.activity] : []),
		...(update.recentActivities ?? []),
		...(update.activity ? [update.activity] : []),
	]) {
		if (event.kind === "tool" && /think|reason/iu.test(event.toolName ?? "")) continue;
		const key = event.toolCallId ? `tool:${event.toolCallId}` : `seq:${event.seq}`;
		const previous = byIdentity.get(key);
		if (!previous || previous.seq <= event.seq) byIdentity.set(key, event);
	}
	return [...byIdentity.values()].sort((a, b) => a.seq - b.seq).slice(-12);
}

function targetIndex(
	runs: readonly SubagentRunUi[],
	start: number,
	count: number,
	update: Pick<SubagentRunUi, "runId" | "to" | "agent" | "task">,
	updateIndex: number,
	claimed: ReadonlySet<number>,
): number {
	const end = start + count;
	if (update.runId) {
		const exact = runs.findIndex((run, index) => index >= start && index < end && run.runId === update.runId);
		if (exact >= 0) return exact;
	}
	const name = update.to ?? update.agent;
	if (update.task) {
		const exactTask = runs.findIndex(
			(run, index) =>
				index >= start &&
				index < end &&
				!claimed.has(index) &&
				run.task === update.task &&
				(!name || (run.to ?? run.agent) === name) &&
				(!update.runId || !run.runId || run.runId === update.runId),
		);
		if (exactTask >= 0) return exactTask;
	}
	const candidates = runs.flatMap((run, index) =>
		index >= start &&
		index < end &&
		!claimed.has(index) &&
		(run.to ?? run.agent) === name &&
		(!update.runId || !run.runId || run.runId === update.runId)
			? [index]
			: [],
	);
	const positional = start + updateIndex;
	if (candidates[updateIndex] != null) return candidates[updateIndex];
	if (candidates[0] != null) return candidates[0];
	return positional < end &&
		!claimed.has(positional) &&
		(!update.runId || !runs[positional]?.runId || runs[positional]?.runId === update.runId)
		? positional
		: -1;
}

export function mergeSubagentDispatchUpdate(
	streaming: Stream,
	toolCallId: string,
	partialResult: unknown,
): SubagentRunUi[] | null {
	const placement = streaming.subagentByToolCallId[toolCallId];
	if (!placement) return null;
	const details = (partialResult as { details?: unknown } | null | undefined)?.details;
	const progress = extractSubagentRuns(details);
	if (!progress) return null;
	const next = [...streaming.subagentRuns];
	const claimed = new Set<number>();
	progress.forEach((update, updateIndex) => {
		const index = targetIndex(next, placement.start, placement.count, update, updateIndex, claimed);
		const current = next[index];
		if (!current) return;
		if (update.revision !== undefined && current.revision !== undefined && update.revision < current.revision)
			return;
		claimed.add(index);
		const recentActivities = activityMerge(current, update);
		const latest = recentActivities?.at(-1);
		next[index] = {
			...current,
			...(update.runId ? { runId: update.runId } : {}),
			...(update.sessionId ? { sessionId: update.sessionId } : {}),
			...(update.childSessionId ? { childSessionId: update.childSessionId } : {}),
			...(update.parentSessionId ? { parentSessionId: update.parentSessionId } : {}),
			...(update.botName ? { botName: update.botName } : {}),
			...(update.lifecycleState ? { lifecycleState: update.lifecycleState } : {}),
			...(update.outcome ? { outcome: update.outcome } : {}),
			...(update.revision !== undefined ? { revision: update.revision } : {}),
			...(update.resumable !== undefined ? { resumable: update.resumable } : {}),
			...(update.needsInputReason ? { needsInputReason: update.needsInputReason } : {}),
			...(update.artifacts ? { artifacts: update.artifacts } : {}),
			...(update.checksRun ? { checksRun: update.checksRun } : {}),
			...(update.reportPath ? { reportPath: update.reportPath } : {}),
			...(update.sessionFile ? { sessionFile: update.sessionFile } : {}),
			...(update.task ? { task: update.task } : {}),
			...(update.brief ? { brief: update.brief } : {}),
			...(update.reviewFiles ? { reviewFiles: update.reviewFiles } : {}),
			...(update.stepCount != null ? { stepCount: update.stepCount } : {}),
			...(update.currentAction !== undefined ? { currentAction: update.currentAction } : {}),
			...(update.currentTool ? { currentTool: update.currentTool } : {}),
			...(update.activity ? { activity: update.activity } : {}),
			...(update.startedAt != null ? { startedAt: update.startedAt } : {}),
			...(update.lastSteerAt != null ? { lastSteerAt: update.lastSteerAt } : {}),
			...(update.durationMs != null ? { durationMs: update.durationMs } : {}),
			...(update.statusText ? { statusText: update.statusText } : {}),
			...(update.statusPhase ? { statusPhase: update.statusPhase } : {}),
			...(update.verdict ? { verdict: update.verdict } : {}),
			...(update.blockingCount != null ? { blockingCount: update.blockingCount } : {}),
			...(update.handoffId ? { handoffId: update.handoffId } : {}),
			...(update.summary ? { summary: update.summary } : {}),
			...(update.artifactPaths ? { artifactPaths: update.artifactPaths } : {}),
			...(update.artifactRefs ? { artifactRefs: update.artifactRefs } : {}),
			...(update.evidenceRefs ? { evidenceRefs: update.evidenceRefs } : {}),
			...(update.supervisorRequest !== undefined
				? { supervisorRequest: update.supervisorRequest ?? undefined }
				: {}),
			...(recentActivities?.length ? { recentActivities } : {}),
			...((latest?.occurredAt ?? update.lastActivityAt)
				? { lastActivityAt: latest?.occurredAt ?? update.lastActivityAt }
				: {}),
		};
	});
	return next;
}

/** Merge the versioned pi-bots lifecycle snapshot idempotently by runId and revision. */
export function mergeSubagentLifecycleUpdate(
	runs: SubagentRunUi[],
	update: SubagentLifecycleEvent,
): SubagentRunUi[] {
	const index = runs.findIndex((run) => run.runId === update.runId);
	const current = index >= 0 ? runs[index] : undefined;
	if (current?.revision !== undefined && current.revision >= update.revision) return runs;
	const status: SubagentRunUi["status"] =
		update.lifecycleState === "running" || update.lifecycleState === "blocked"
			? "running"
			: update.lifecycleState === "completed"
				? "done"
				: "error";
	const next: SubagentRunUi = {
		...(current ?? { key: `lifecycle:${update.runId}`, agent: update.botName }),
		agent: update.botName || current?.agent || "subagent",
		to: update.botName,
		runId: update.runId,
		dispatchId: update.dispatchId,
		sessionId: update.childSessionId,
		childSessionId: update.childSessionId,
		parentSessionId: update.parentSessionId,
		botName: update.botName,
		lifecycleState: update.lifecycleState,
		outcome: update.lifecycleState === "running" ? undefined : (update.outcome ?? current?.outcome),
		revision: update.revision,
		resumable: update.resumable,
		status,
		needsInputReason:
			update.lifecycleState === "blocked"
				? (update.needsInputReason ?? current?.needsInputReason)
				: undefined,
		...(update.sessionFile ? { sessionFile: update.sessionFile } : {}),
		...(update.handoffId ? { handoffId: update.handoffId } : {}),
		...(update.artifacts ? { artifacts: update.artifacts } : {}),
		...(update.checksRun ? { checksRun: update.checksRun } : {}),
		...(update.reportPath ? { reportPath: update.reportPath } : {}),
		...(update.summary ? { summary: update.summary } : {}),
	};
	return index < 0 ? [...runs, next] : runs.map((run, itemIndex) => (itemIndex === index ? next : run));
}

function mergeTerminalRun(
	placeholder: SubagentRunUi | undefined,
	result: SubagentRunUi,
	isError: boolean,
): SubagentRunUi {
	const activities = placeholder ? activityMerge(placeholder, result) : result.recentActivities;
	const startedAt = placeholder?.startedAt ?? result.startedAt;
	const startedAtMs =
		typeof startedAt === "number"
			? startedAt
			: typeof startedAt === "string"
				? Date.parse(startedAt)
				: Number.NaN;
	return {
		...(placeholder ?? {}),
		...result,
		agent: result.agent === "subagent" ? (placeholder?.agent ?? result.agent) : result.agent,
		key: placeholder?.key ?? result.key,
		status: isError || result.status === "error" ? "error" : "done",
		...(startedAt !== undefined ? { startedAt } : {}),
		...(result.durationMs == null && Number.isFinite(startedAtMs)
			? { durationMs: Math.max(0, Date.now() - startedAtMs) }
			: {}),
		...(placeholder?.runId && !result.runId ? { runId: placeholder.runId } : {}),
		...(placeholder?.task && !result.task ? { task: placeholder.task } : {}),
		...(placeholder?.brief && !result.brief ? { brief: placeholder.brief } : {}),
		...(activities?.length ? { recentActivities: activities } : {}),
	};
}

export function finishSubagentDispatch(
	streaming: Stream,
	toolCallId: string,
	result: unknown,
	isError: boolean,
): Stream | null {
	const placement = streaming.subagentByToolCallId[toolCallId];
	const extracted = extractSubagentRuns(result);
	if (!placement && !extracted?.length) return null;
	const start = placement?.start ?? streaming.subagentRuns.length;
	const count = placement?.count ?? 0;
	const placeholders = placement ? streaming.subagentRuns.slice(start, start + count) : [];
	const before = streaming.subagentRuns.slice(0, start);
	const after = placement ? streaming.subagentRuns.slice(start + count) : [];
	const finalStatus: SubagentRunUi["status"] = isError ? "error" : "done";
	const runs = extracted?.length
		? extracted.map((data, index) => {
				const resultRun: SubagentRunUi = { ...data, key: `${toolCallId}:${index}` };
				const placeholder = data.runId
					? placeholders.find((run) => run.runId === data.runId)
					: placeholders[index]?.agent === data.agent
						? placeholders[index]
						: placeholders.find((run) => run.agent === data.agent);
				return mergeTerminalRun(placeholder, resultRun, isError && !data.runId);
			})
		: placeholders.map((placeholder) => ({ ...placeholder, status: finalStatus }));
	return {
		...withoutTool(streaming, toolCallId),
		subagentByToolCallId: Object.fromEntries(
			Object.entries(streaming.subagentByToolCallId).filter(([id]) => id !== toolCallId),
		),
		subagentRuns: [...before, ...runs, ...after],
	};
}
