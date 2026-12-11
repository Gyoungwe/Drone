import {
	MAX_PENDING_QUEUE_SIZE,
	type SessionMeta,
	type SubagentLifecycleState,
	type SubagentRunUi,
} from "@drone/shared";
import { useEffect, useMemo } from "react";
import type { useT } from "../../i18n";
import {
	type ActiveSubagentView,
	mergeOneRun,
	selectParentLifecycleRuns,
	useSubagentSessionsStore,
} from "../../stores/subagent-sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";

type Translate = ReturnType<typeof useT>;
export type SubagentTone = "ok" | "warn" | "err" | "working" | "idle";

/** Host pending queue cap for queued messages on a live child session (shared with backend). */
export const SUBAGENT_FOLLOWUP_QUEUE_LIMIT = MAX_PENDING_QUEUE_SIZE;

export function asSubagentTimestamp(value: number | string | undefined): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string") return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

export function resolveChildSessionId(
	run: Pick<SubagentRunUi, "childSessionId" | "sessionId">,
): string | undefined {
	const id = run.childSessionId ?? run.sessionId;
	return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

export function resolveSubagentLifecycleState(run: SubagentRunUi): SubagentLifecycleState {
	if (run.lifecycleState) return run.lifecycleState;
	if (run.outcome === "blocked") return "blocked";
	if (run.outcome === "stopped_without_report") return "stopped_without_report";
	if (run.outcome === "cancelled") return "cancelled";
	if (run.outcome === "failed") return "failed";
	if (run.outcome === "succeeded") return "completed";
	if (run.status === "running") return "running";
	if (run.status === "error") return "failed";
	if (run.verdict === "blocked") return "blocked";
	if (run.verdict === "fail") return "failed";
	return "completed";
}

export function isSubagentActive(run: SubagentRunUi): boolean {
	const state = resolveSubagentLifecycleState(run);
	return state === "running" || state === "blocked";
}

export function isSubagentResumable(
	run: SubagentRunUi | undefined,
	meta: SessionMeta | undefined,
	liveAgentActive?: boolean,
): boolean {
	if (meta?.readOnly) return false;
	if (run?.resumable === false) return false;
	if (run?.resumable === true) return true;
	if (liveAgentActive) return true;
	if (meta?.active && !meta.readOnly) return true;
	if (!run) return false;
	return isSubagentActive(run);
}

export function subagentLifecycleTone(state: SubagentLifecycleState, isStalled = false): SubagentTone {
	if (state === "blocked") return "warn";
	if (state === "stopped_without_report") return "warn";
	if (state === "failed") return "err";
	if (state === "cancelled") return "idle";
	if (state === "running") return isStalled ? "warn" : "working";
	return "ok";
}

export function subagentLifecycleLabel(state: SubagentLifecycleState, t: Translate): string {
	switch (state) {
		case "running":
			return t("subagentActivity.running");
		case "blocked":
			return t("subagentActivity.blocked");
		case "stopped_without_report":
			return t("subagentActivity.stoppedWithoutReport");
		case "failed":
			return t("subagentActivity.failed");
		case "cancelled":
			return t("subagentActivity.cancelled");
		case "completed":
			return t("subagentActivity.done");
	}
}

export function hasHandoffV2Details(run: SubagentRunUi | undefined): boolean {
	if (!run) return false;
	return Boolean(
		run.outcome ||
			run.lifecycleState === "blocked" ||
			run.lifecycleState === "stopped_without_report" ||
			run.needsInputReason ||
			run.supervisorRequest?.message ||
			run.reportPath ||
			(run.artifacts && run.artifacts.length > 0) ||
			(run.checksRun && run.checksRun.length > 0),
	);
}

export function useSubagentSessionModel(active: ActiveSubagentView) {
	const lifecycleRuns = useSubagentSessionsStore((s) => selectParentLifecycleRuns(s, active.parentSessionId));
	const sessionMeta = useSubagentSessionsStore((s) => s.sessionMetaById[active.childSessionId]);
	const loading = useSubagentSessionsStore((s) => s.loadingChildId === active.childSessionId);
	const loadError = useSubagentSessionsStore((s) => s.loadError);
	const childTranscript = useTranscriptStore((s) => selectTranscript(s, active.childSessionId));

	const resolvedRun = useMemo(() => {
		const live = lifecycleRuns.find(
			(item) =>
				(active.runId && item.runId === active.runId) ||
				item.childSessionId === active.childSessionId ||
				item.sessionId === active.childSessionId,
		);
		if (!live) return active.run;
		return active.run ? mergeOneRun(active.run, live) : live;
	}, [lifecycleRuns, active.runId, active.childSessionId, active.run]);

	const lifecycleState = resolvedRun
		? resolveSubagentLifecycleState(resolvedRun)
		: childTranscript.agentActive
			? "running"
			: sessionMeta?.readOnly
				? "completed"
				: "running";
	const resumable = isSubagentResumable(resolvedRun, sessionMeta, childTranscript.agentActive);
	const runningNow =
		(resolvedRun ? isSubagentActive(resolvedRun) : childTranscript.agentActive) && !sessionMeta?.readOnly;
	const startedAt = asSubagentTimestamp(resolvedRun?.startedAt ?? sessionMeta?.createdAt);
	return {
		resolvedRun,
		lifecycleState,
		resumable,
		runningNow,
		loading,
		loadError,
		childTranscript,
		startedAt,
		durationMs: resolvedRun?.durationMs,
		metaCwd: sessionMeta?.cwd,
		botName: resolvedRun?.botName ?? resolvedRun?.to ?? active.botName,
	};
}

export function useEscapeBack(onBack: () => void): void {
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
			if (document.querySelector("dialog[open], [popover]:popover-open")) return;
			event.preventDefault();
			onBack();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onBack]);
}
