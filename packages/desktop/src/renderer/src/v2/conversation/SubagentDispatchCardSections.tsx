import type { SubagentActivityEvent, SubagentRunUi } from "@drone/shared";
import { StaticMarkdown } from "../../components/StaticMarkdown";
import type { useT } from "../../i18n";
import { MetaTag, StatusChip, V2Button } from "../primitives";
import { SubagentHandoffCard } from "./SubagentHandoffCard";

type Translate = ReturnType<typeof useT>;
export type SubagentCardTone = "ok" | "warn" | "err" | "working" | "idle";
export interface BriefField {
	label: string;
	text: string;
}

export function formatSubagentDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h ${minutes}m`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

function ActivityRow({ event, t }: { event: SubagentActivityEvent; t: Translate }) {
	const title = event.kind === "message" ? event.text : event.toolName || t("subagentActivity.activityTool");
	const detail = event.kind === "tool" ? event.argsSummary : undefined;
	const status =
		event.status === "error"
			? t("subagentActivity.failed")
			: t(event.status === "running" ? "subagentActivity.running" : "subagentActivity.done");
	return (
		<li className="v2-subrun-activity-row">
			<span className={`v2-subrun-activity-dot is-${event.status}`} aria-hidden="true" />
			<span className="v2-subrun-activity-content">
				<span className="v2-subrun-activity-title">{title}</span>
				{detail && <span className="v2-subrun-activity-detail">{detail}</span>}
			</span>
			<span className="v2-subrun-activity-meta">
				{event.durationMs != null && formatSubagentDuration(event.durationMs)}
				<span>{status}</span>
			</span>
		</li>
	);
}

function BriefBody({ run, fields, t }: { run: SubagentRunUi; fields: BriefField[]; t: Translate }) {
	return (
		<div className="v2-subrun-brief-body">
			{run.task && <p>{run.task}</p>}
			{fields.map((field) => (
				<p key={field.label}>
					<strong>{field.label}</strong>
					{field.text}
				</p>
			))}
			{run.reviewFiles?.length ? (
				<ul className="v2-subrun-tags" aria-label={t("subagentActivity.reviewFiles")}>
					{run.reviewFiles.map((path) => (
						<li key={path}>
							<MetaTag>{path}</MetaTag>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

export function AssignmentSection({
	run,
	fields,
	preview,
	showBrief,
	t,
	onToggle,
}: {
	run: SubagentRunUi;
	fields: BriefField[];
	preview?: string;
	showBrief: boolean;
	t: Translate;
	onToggle: () => void;
}) {
	return (
		<section className="v2-subrun-expanded-section">
			<div className="v2-subrun-section-head">
				<strong>{t("subagentActivity.assignment")}</strong>
				{(run.task || fields.length > 0) && (
					<V2Button variant="link" size="xs" onClick={onToggle}>
						{showBrief ? t("subagentActivity.hideBrief") : t("subagentActivity.showBrief")}
					</V2Button>
				)}
			</div>
			<p className="v2-subrun-quote">{preview || t("subagentActivity.noTask")}</p>
			{showBrief && <BriefBody run={run} fields={fields} t={t} />}
		</section>
	);
}

export function ActivitySection({
	run,
	activities,
	showAll,
	t,
	onToggle,
}: {
	run: SubagentRunUi;
	activities: SubagentActivityEvent[];
	showAll: boolean;
	t: Translate;
	onToggle: () => void;
}) {
	const visible = showAll ? activities : activities.slice(-4);
	return (
		<section className="v2-subrun-expanded-section">
			<div className="v2-subrun-section-head">
				<strong>{t("subagentActivity.activityTitle")}</strong>
			</div>
			{activities.length ? (
				<ol
					className={`v2-subrun-activity-list${showAll ? " is-scrollable" : ""}`}
					aria-label={t("subagentActivity.activityTitle")}
				>
					{visible.map((event) => (
						<ActivityRow key={`${event.toolCallId ?? event.seq}:${event.seq}`} event={event} t={t} />
					))}
				</ol>
			) : (
				<p className="v2-subrun-muted">{run.currentAction || t("subagentActivity.noActivity")}</p>
			)}
			{activities.length > 4 && (
				<V2Button variant="link" size="xs" onClick={onToggle}>
					{showAll
						? t("subagentActivity.hideActivities")
						: t("subagentActivity.showActivities", { count: activities.length })}
				</V2Button>
			)}
		</section>
	);
}

export function ReportSection({
	run,
	output,
	tone,
	status,
	verdict,
	t,
	onInspect,
	onOpenSession,
}: {
	run: SubagentRunUi;
	output?: string;
	tone: SubagentCardTone;
	status: string;
	verdict?: string;
	t: Translate;
	onInspect: () => void;
	onOpenSession?: () => void;
}) {
	const result = output ?? run.summary;
	return (
		<section className="v2-subrun-expanded-section">
			<div className="v2-subrun-section-head">
				<strong>{t("subagentActivity.reportTitle")}</strong>
				<StatusChip tone={tone}>{status}</StatusChip>
				{verdict && <span className={`v2-chain-verdict is-${tone}`}>{verdict}</span>}
			</div>
			<SubagentHandoffCard
				run={run}
				compact
				hideSummary={Boolean(result?.trim() && run.summary?.trim() && result.trim() === run.summary.trim())}
			/>
			{result?.trim() ? (
				<div className="v2-subrun-result markdown-body select-text">
					<StaticMarkdown content={result} />
				</div>
			) : (
				<p className="v2-subrun-muted">{run.statusText || t("subagentActivity.noOutputYet")}</p>
			)}
			{run.artifactPaths?.length ? (
				<ul className="v2-subrun-tags" aria-label={t("subagentActivity.artifacts")}>
					{run.artifactPaths.map((path) => (
						<li key={path}>
							<MetaTag>{path}</MetaTag>
						</li>
					))}
				</ul>
			) : null}
			<div className="v2-subrun-report-actions">
				{onOpenSession && (
					<V2Button variant="primary" size="xs" data-testid="subagent-enter-session" onClick={onOpenSession}>
						{t("subagentActivity.enterChildSession")}
					</V2Button>
				)}
				<V2Button variant="link" size="xs" onClick={onInspect}>
					{t("subagentActivity.openFullInspector")}
				</V2Button>
			</div>
		</section>
	);
}
