import type { SubagentActivityEvent, SubagentRunUi } from "@drone/shared";
import { useEffect, useState } from "react";
import { SubagentAvatar } from "../../components/chat/SubagentAvatar";
import { avatarStateForRunUi } from "../../components/chat/subagent-avatar";
import { useT } from "../../i18n";
import { summarizeSubagentOutput } from "./process-model";
import {
	ActivitySection,
	AssignmentSection,
	formatSubagentDuration,
	ReportSection,
} from "./SubagentDispatchCardSections";
import {
	isSubagentActive,
	resolveSubagentLifecycleState,
	subagentLifecycleLabel,
	subagentLifecycleTone,
} from "./subagent-lifecycle-view";
import "./subagent-session-view.css";

const STALE_AFTER_MS = 5 * 60_000;
type Translate = ReturnType<typeof useT>;

interface CardPresentation {
	activities: SubagentActivityEvent[];
	elapsed?: number;
	route: string;
	action?: string;
	tone: "ok" | "warn" | "err" | "working" | "idle";
	status: string;
	verdict?: string;
	updatesLabel: string;
	isStalled: boolean;
	isBlocked: boolean;
}

function timestamp(value: number | string | undefined): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string") return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function activityRows(run: SubagentRunUi): SubagentActivityEvent[] {
	const byId = new Map<string, SubagentActivityEvent>();
	for (const event of [...(run.recentActivities ?? []), ...(run.activity ? [run.activity] : [])]) {
		if (event.kind === "tool" && /think|reason/iu.test(event.toolName ?? "")) continue;
		const key = event.toolCallId ? `call:${event.toolCallId}` : `seq:${event.seq}`;
		const previous = byId.get(key);
		if (!previous || event.seq >= previous.seq) byId.set(key, event);
	}
	return [...byId.values()].sort((a, b) => a.seq - b.seq).slice(-12);
}

function runTone(run: SubagentRunUi): CardPresentation["tone"] {
	const state = resolveSubagentLifecycleState(run);
	if (run.lifecycleState || run.outcome) return subagentLifecycleTone(state);
	if (run.status === "error") return "err";
	if (run.status === "running") return "working";
	if (run.verdict === "fail" || run.verdict === "blocked") return "err";
	if (run.verdict === "revise" || run.verdict === "issue") return "warn";
	return "ok";
}

function statusText(run: SubagentRunUi, t: Translate): string {
	if (run.lifecycleState || run.outcome) {
		return subagentLifecycleLabel(resolveSubagentLifecycleState(run), t);
	}
	if (
		run.status === "error" ||
		(run.status === "done" && (run.verdict === "fail" || run.verdict === "blocked"))
	)
		return t("subagentActivity.failed");
	return run.status === "running" ? t("subagentActivity.running") : t("subagentActivity.done");
}

function verdictText(run: SubagentRunUi, t: Translate): string | undefined {
	if (run.status === "running" || run.status === "error") return undefined;
	if (run.verdict === "revise" || run.verdict === "issue")
		return t("subagentActivity.revise", { count: run.blockingCount ?? 0 });
	if (run.verdict === "pass") return t("subagentActivity.pass");
	return run.verdict === "fail" || run.verdict === "blocked" ? t("subagentActivity.failed") : undefined;
}

function briefLine(run: SubagentRunUi): string | undefined {
	const goal = run.brief?.goal;
	if (typeof goal === "string" && goal.trim()) return goal.trim();
	return run.task?.split(/[。！？!?\n]/u)[0]?.trim() || undefined;
}

function briefFields(run: SubagentRunUi, t: Translate) {
	const fields = [
		["goal", t("subagentActivity.briefGoal")],
		["scope", t("subagentActivity.briefScope")],
		["acceptance", t("subagentActivity.briefAcceptance")],
		["verify", t("subagentActivity.briefVerify")],
		["report", t("subagentActivity.briefReport")],
	] as const;
	return fields.flatMap(([key, label]) => {
		const value = run.brief?.[key];
		const text = Array.isArray(value)
			? value.filter((item): item is string => typeof item === "string").join(" · ")
			: value;
		return typeof text === "string" && text.trim() ? [{ label, text }] : [];
	});
}

function presentRun(
	run: SubagentRunUi,
	output: string | undefined,
	now: number,
	t: Translate,
): CardPresentation {
	const lifecycleState = resolveSubagentLifecycleState(run);
	const isBlocked = lifecycleState === "blocked";
	const running = isSubagentActive(run);
	const activities = activityRows(run);
	const started = timestamp(run.startedAt);
	const last = timestamp(run.lastActivityAt ?? run.startedAt);
	const staleFor = lifecycleState === "running" && last != null ? now - last : 0;
	const isStalled = staleFor >= STALE_AFTER_MS;
	const elapsed = running && started != null ? now - started : run.durationMs;
	const status = isStalled
		? t("subagentActivity.stalled", { time: formatSubagentDuration(staleFor) })
		: statusText(run, t);
	const stepCount = run.stepCount != null && run.stepCount > 0 ? run.stepCount : undefined;
	const updatesLabel = stepCount
		? t(running ? "subagentActivity.step" : "subagentActivity.steps", { count: stepCount })
		: activities.length
			? t("subagentActivity.updates", { count: activities.length })
			: running
				? t("subagentActivity.dispatched")
				: status;
	return {
		activities,
		elapsed,
		route: `${run.from ?? "main"} → ${run.to ?? run.agent}`,
		action: isBlocked
			? run.needsInputReason || t("subagentActivity.needsInputAction")
			: lifecycleState === "running"
				? run.currentAction ||
					(stepCount ? t("subagentActivity.step", { count: stepCount }) : t("subagentActivity.dispatched"))
				: lifecycleState === "stopped_without_report"
					? summarizeSubagentOutput(output ?? run.summary) || t("subagentActivity.stoppedWithoutReportHint")
					: run.status === "error"
						? run.statusText || summarizeSubagentOutput(output ?? run.summary)
						: summarizeSubagentOutput(output ?? run.summary),
		tone: isStalled ? "warn" : runTone(run),
		status,
		verdict: verdictText(run, t),
		updatesLabel,
		isStalled,
		isBlocked,
	};
}

function SummaryRow({
	run,
	presentation,
	expanded,
	onToggle,
}: {
	run: SubagentRunUi;
	presentation: CardPresentation;
	expanded: boolean;
	onToggle: () => void;
}) {
	const label = [
		run.to ?? run.agent,
		presentation.status,
		presentation.verdict,
		presentation.route,
		presentation.action,
		presentation.elapsed == null ? undefined : formatSubagentDuration(presentation.elapsed),
	]
		.filter(Boolean)
		.join(" · ")
		.slice(0, 240);
	return (
		<button
			type="button"
			className="v2-subrun-row"
			data-testid="subagent-run-row"
			aria-label={label}
			aria-expanded={expanded}
			onClick={onToggle}
		>
			<SubagentAvatar
				name={run.to ?? run.agent}
				source={run.panel?.source}
				state={avatarStateForRunUi(run.status)}
			/>
			<span className={`v2-subrun-status-dot is-${presentation.tone}`} aria-hidden="true" />
			<span className="v2-subrun-updates">{presentation.updatesLabel}</span>
			<span className="v2-subrun-route">{presentation.route}</span>
			<span className="v2-subrun-summary" title={presentation.action}>
				{presentation.action}
			</span>
			{presentation.elapsed != null && (
				<span className="v2-subrun-duration">{formatSubagentDuration(presentation.elapsed)}</span>
			)}
			<span
				className={`v2-chain-verdict v2-subrun-status-label is-${presentation.tone}`}
				data-testid="subagent-run-status"
			>
				{presentation.status}
			</span>
			{presentation.verdict && (
				<span className={`v2-chain-verdict is-${presentation.tone}`}>{presentation.verdict}</span>
			)}
			<span className={`v2-subrun-caret${expanded ? " is-open" : ""}`} aria-hidden="true">
				›
			</span>
		</button>
	);
}

export function SubagentDispatchCard({
	run,
	output,
	onInspect,
	onOpenSession,
}: {
	run: SubagentRunUi;
	output?: string;
	onInspect: () => void;
	onOpenSession?: () => void;
}) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const [showBrief, setShowBrief] = useState(false);
	const [showAll, setShowAll] = useState(false);
	const [now, setNow] = useState(Date.now());
	const presentation = presentRun(run, output, now, t);
	const fields = briefFields(run, t);
	const active = isSubagentActive(run);
	useEffect(() => {
		if (!active) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [active]);
	return (
		<article
			className={`v2-subrun-card${expanded ? " is-expanded" : ""}${presentation.isStalled ? " is-stalled" : ""}${presentation.isBlocked ? " is-blocked" : ""}`}
			data-subagent-run-id={run.runId ?? run.key}
			data-testid="subagent-dispatch-card"
		>
			<SummaryRow
				run={run}
				presentation={presentation}
				expanded={expanded}
				onToggle={() => setExpanded((value) => !value)}
			/>
			{expanded && (
				<div className="v2-subrun-expanded" data-testid="subagent-expanded-report">
					<AssignmentSection
						run={run}
						fields={fields}
						preview={briefLine(run)}
						showBrief={showBrief}
						t={t}
						onToggle={() => setShowBrief((value) => !value)}
					/>
					<ActivitySection
						run={run}
						activities={presentation.activities}
						showAll={showAll}
						t={t}
						onToggle={() => setShowAll((value) => !value)}
					/>
					<ReportSection
						run={run}
						output={output}
						tone={presentation.tone}
						status={presentation.status}
						verdict={presentation.verdict}
						t={t}
						onInspect={onInspect}
						onOpenSession={onOpenSession}
					/>
				</div>
			)}
		</article>
	);
}
