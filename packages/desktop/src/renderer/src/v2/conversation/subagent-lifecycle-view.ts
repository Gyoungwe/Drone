import type { SessionMeta, SubagentLifecycleState, SubagentRunUi } from "@drone/shared";
import type { useT } from "../../i18n";

type Translate = ReturnType<typeof useT>;
export type SubagentTone = "ok" | "warn" | "err" | "working" | "idle";

/** Host pending queue cap for followUp messages on a live child session. */
export const SUBAGENT_FOLLOWUP_QUEUE_LIMIT = 3;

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
			run.needsInputReason ||
			run.reportPath ||
			(run.artifacts && run.artifacts.length > 0) ||
			(run.checksRun && run.checksRun.length > 0),
	);
}
