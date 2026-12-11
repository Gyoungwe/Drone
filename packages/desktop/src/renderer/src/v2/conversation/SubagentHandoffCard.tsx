import type { SubagentRunUi } from "@drone/shared";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { InlineBanner, MetaTag, StatusChip, V2Button } from "../primitives";
import {
	hasHandoffV2Details,
	resolveSubagentLifecycleState,
	subagentLifecycleLabel,
	subagentLifecycleTone,
} from "./subagent-lifecycle-view";

function openArtifactPreview(path: string, cwd: string | null | undefined): void {
	const resolvedCwd = cwd ?? useSessionsStore.getState().cwd;
	useUiStore.getState().openResourcePreview({
		href: path,
		label: path.split(/[\\/]/u).pop() ?? path,
		...(resolvedCwd ? { cwd: resolvedCwd } : {}),
		confineToCwd: true,
	});
}

function ChecksList({ checks }: { checks: NonNullable<SubagentRunUi["checksRun"]> }) {
	const t = useT();
	if (checks.length === 0) return null;
	return (
		<div className="v2-subhandoff-section">
			<span className="v2-subhandoff-label">{t("subagentActivity.checksRun")}</span>
			<ul className="v2-subhandoff-checks" aria-label={t("subagentActivity.checksRun")}>
				{checks.map((check) => (
					<li
						key={`${check.name}:${check.status}:${check.summary ?? ""}`}
						className="v2-subhandoff-check-row"
					>
						<span className={`v2-subhandoff-check-dot is-${check.status}`} aria-hidden="true" />
						<span className="v2-subhandoff-check-name">{check.name}</span>
						{check.summary && <span className="v2-subhandoff-check-summary">{check.summary}</span>}
					</li>
				))}
			</ul>
		</div>
	);
}

function ArtifactsList({
	artifacts,
	reportPath,
	cwd,
}: {
	artifacts: NonNullable<SubagentRunUi["artifacts"]>;
	reportPath?: string;
	cwd?: string | null;
}) {
	const t = useT();
	const visibleArtifacts = artifacts.filter(
		(artifact, pos, list) =>
			artifact.path !== reportPath && list.findIndex((item) => item.path === artifact.path) === pos,
	);
	if (visibleArtifacts.length === 0 && !reportPath) return null;
	return (
		<div className="v2-subhandoff-section">
			<span className="v2-subhandoff-label">{t("subagentActivity.artifacts")}</span>
			<ul className="v2-subhandoff-artifacts" aria-label={t("subagentActivity.artifacts")}>
				{reportPath && (
					<li className="v2-subhandoff-artifact-item">
						<V2Button
							variant="link"
							size="xs"
							className="v2-subhandoff-artifact-btn"
							onClick={() => openArtifactPreview(reportPath, cwd)}
						>
							<MetaTag tone="accent">{reportPath}</MetaTag>
						</V2Button>
						<span className="v2-subhandoff-artifact-kind">{t("subagentActivity.reportPathLabel")}</span>
					</li>
				)}
				{visibleArtifacts.map((artifact) => (
					<li key={artifact.path} className="v2-subhandoff-artifact-item">
						<V2Button
							variant="link"
							size="xs"
							className="v2-subhandoff-artifact-btn"
							onClick={() => openArtifactPreview(artifact.path, cwd)}
						>
							<MetaTag>{artifact.path}</MetaTag>
						</V2Button>
						{artifact.kind && <span className="v2-subhandoff-artifact-kind">{artifact.kind}</span>}
						{artifact.summary && <span className="v2-subhandoff-artifact-summary">{artifact.summary}</span>}
					</li>
				))}
			</ul>
		</div>
	);
}

/** Structured Handoff v2 receipt card for child session views and expanded dispatch cards. */
export function SubagentHandoffCard({
	run,
	cwd,
	compact = false,
	hideSummary = false,
}: {
	run: SubagentRunUi | undefined;
	cwd?: string | null;
	compact?: boolean;
	hideSummary?: boolean;
}) {
	const t = useT();
	if (!run || !hasHandoffV2Details(run)) return null;
	const state = resolveSubagentLifecycleState(run);
	const tone = subagentLifecycleTone(state);
	const label = subagentLifecycleLabel(state, t);
	const artifacts = run.artifacts ?? [];
	const checksRun = run.checksRun ?? [];

	return (
		<section
			className={`v2-subhandoff-card${compact ? " is-compact" : ""}`}
			data-testid="subagent-handoff-card"
			aria-label={t("subagentActivity.handoffCardTitle")}
		>
			<div className="v2-subhandoff-head">
				<strong>{t("subagentActivity.handoffCardTitle")}</strong>
				<StatusChip tone={tone}>{label}</StatusChip>
			</div>
			{state === "blocked" && (
				<InlineBanner tone="warn" testId="subagent-blocked-banner">
					<strong>{t("subagentActivity.needsInputTitle")}</strong>
					{(run.needsInputReason ?? run.supervisorRequest?.message) && (
						<span> · {run.needsInputReason ?? run.supervisorRequest?.message}</span>
					)}
				</InlineBanner>
			)}
			{state === "stopped_without_report" && (
				<InlineBanner tone="warn" testId="subagent-stopped-no-report-banner">
					{t("subagentActivity.stoppedWithoutReportHint")}
				</InlineBanner>
			)}
			{!hideSummary && run.summary && <p className="v2-subhandoff-summary">{run.summary}</p>}
			<ChecksList checks={checksRun} />
			<ArtifactsList artifacts={artifacts} reportPath={run.reportPath} cwd={cwd} />
		</section>
	);
}
