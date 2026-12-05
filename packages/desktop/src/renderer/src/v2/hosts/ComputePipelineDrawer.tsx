import type { ComputeHost, ComputeJob } from "@drone/shared";
import { useEffect, useRef } from "react";
import { useT } from "../../i18n";
import { useComputeStore } from "../../stores/compute";
import { askConfirm } from "../confirm-store";
import { type ChipTone, StatusChip } from "../settings/parts";
import { isActiveJob, jobElapsed, jobPercent } from "./host-model";

const JOB_TONE: Record<ComputeJob["state"], ChipTone> = {
	running: "working",
	queued: "warn",
	succeeded: "ok",
	failed: "err",
	cancelled: "idle",
	unknown: "idle",
};

export type SchedulerBadgeKind = "local" | "ssh" | "slurm" | "pbs";

function readOptionalString(job: ComputeJob, key: string): string | undefined {
	const raw = job as unknown as Record<string, unknown>;
	const val = raw[key];
	return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

export function inferJobScheduler(job: ComputeJob, host?: ComputeHost): SchedulerBadgeKind {
	const remoteId = readOptionalString(job, "remoteId") ?? readOptionalString(job, "schedulerJobId");
	const text =
		`${job.publicSummary ?? ""} ${job.progress?.stage ?? ""} ${remoteId ?? ""} ${job.label ?? ""}`.toLowerCase();
	if (text.includes("slurm") || text.includes("sbatch")) return "slurm";
	if (text.includes("pbs") || text.includes("qsub") || /\.pbs/i.test(remoteId ?? "")) return "pbs";
	if (host?.kind === "scheduler") return "slurm";
	if (host?.kind === "ssh") return "ssh";
	return job.hostId === "local" ? "local" : "ssh";
}

export function extractPeakMemory(job: ComputeJob): string | undefined {
	const raw = job as unknown as Record<string, unknown>;
	if (typeof raw.maxRss === "string" && raw.maxRss.trim()) return raw.maxRss.trim();
	const usage = raw.usage as Record<string, unknown> | undefined;
	if (usage && typeof usage.maxRss === "string" && usage.maxRss.trim()) return usage.maxRss.trim();
	return undefined;
}

export function extractOutputDir(job: ComputeJob): string | undefined {
	const raw = job as unknown as Record<string, unknown>;
	if (typeof raw.outputDir === "string" && raw.outputDir.trim()) return raw.outputDir.trim();
	const firstArtifact = job.artifacts?.[0]?.path;
	return typeof firstArtifact === "string" && firstArtifact.trim() ? firstArtifact.trim() : undefined;
}

export interface ComputePipelineDrawerProps {
	job: ComputeJob;
	host?: ComputeHost;
	onRefresh: () => void;
}

/** 桌面端同图层右边栏作业详情：展示调度器、资源/耗时、产物路径与实时滚动日志流。 */
export function ComputePipelineDrawer({ job, host, onRefresh }: ComputePipelineDrawerProps) {
	const t = useT();
	const logChunk = useComputeStore((s) => s.logsByJob[job.id]);
	const logRef = useRef<HTMLPreElement | null>(null);
	const scheduler = inferJobScheduler(job, host);
	const elapsed = jobElapsed(job, Date.now());
	const pct = jobPercent(job);
	const peakMem = extractPeakMemory(job);
	const outputDir = extractOutputDir(job);
	const queueId = readOptionalString(job, "remoteId") ?? readOptionalString(job, "schedulerJobId");
	const name = job.label ?? job.id;

	useEffect(() => {
		void useComputeStore.getState().loadLogs(job.id);
	}, [job.id]);

	const logText = logChunk?.text ?? "";
	useEffect(() => {
		const el = logRef.current;
		if (el && logText.length >= 0) el.scrollTop = el.scrollHeight;
	}, [logText]);

	const handleCancel = async () => {
		const ok = await askConfirm({
			title: t("panel.compute.v2.cancelTitle", { name }),
			body: t("panel.compute.v2.cancelBody"),
			confirmLabel: t("panel.compute.v2.cancel"),
			danger: true,
		});
		if (ok) await useComputeStore.getState().cancelJob(job.id);
	};

	const handleRefresh = () => {
		onRefresh();
		void useComputeStore.getState().loadLogs(job.id);
	};

	return (
		<div className="v2-job-drawer" data-testid="v2-job-drawer">
			<div className="v2-job-drawer-top">
				<div className="v2-job-drawer-title">
					<span className="truncate">{name}</span>
					<StatusChip tone={JOB_TONE[job.state]}>
						{t(`panel.compute.v2.drawer.phase.${job.state}`)}
					</StatusChip>
					<span className="v2-job-sched-badge v2-host-mono">
						{t(`panel.compute.v2.drawer.scheduler.${scheduler}`)}
					</span>
				</div>

				{job.state === "running" && (
					<progress
						className="v2-job-progress"
						aria-label={name}
						value={pct}
						max={pct !== undefined ? 100 : undefined}
					/>
				)}

				<div className="v2-job-drawer-meta">
					<span className="v2-job-drawer-label">{t("panel.compute.v2.drawer.jobId")}</span>
					<span className="v2-job-drawer-val v2-host-mono">{job.id}</span>

					{queueId && (
						<>
							<span className="v2-job-drawer-label">{t("panel.compute.v2.drawer.schedulerJobId")}</span>
							<span className="v2-job-drawer-val v2-host-mono">{queueId}</span>
						</>
					)}

					<span className="v2-job-drawer-label">{t("panel.compute.v2.drawer.schedulerKind")}</span>
					<span className="v2-job-drawer-val v2-host-mono">
						{t(`panel.compute.v2.drawer.scheduler.${scheduler}`)}
					</span>

					<span className="v2-job-drawer-label">{t("panel.compute.v2.elapsed", { time: "" }).trim()}</span>
					<span className="v2-job-drawer-val v2-host-mono">
						{elapsed ?? t("panel.compute.v2.drawer.notAvailable")}
					</span>

					<span className="v2-job-drawer-label">{t("panel.compute.v2.drawer.peakMem")}</span>
					<span className="v2-job-drawer-val v2-host-mono">
						{peakMem ?? t("panel.compute.v2.drawer.notAvailable")}
					</span>

					<span className="v2-job-drawer-label">{t("panel.compute.v2.drawer.outputDir")}</span>
					<span className="v2-job-drawer-val v2-host-mono">
						{outputDir ?? t("panel.compute.v2.drawer.notAvailable")}
					</span>
				</div>

				<div className="v2-job-drawer-actions">
					<button type="button" className="v2-host-btn" onClick={handleRefresh}>
						{t("panel.compute.v2.drawer.refresh")}
					</button>
					{isActiveJob(job) && (
						<button type="button" className="v2-host-btn is-danger" onClick={() => void handleCancel()}>
							{t("panel.compute.v2.cancel")}
						</button>
					)}
				</div>
			</div>

			<div className="v2-job-drawer-logwrap">
				<div className="v2-doc-group-title">{t("panel.compute.v2.drawer.liveLogs")}</div>
				<pre ref={logRef} className="v2-code-block v2-job-drawer-log" role="log" aria-live="polite">
					{logChunk?.text || t("panel.compute.v2.noLogs")}
				</pre>
			</div>
		</div>
	);
}
