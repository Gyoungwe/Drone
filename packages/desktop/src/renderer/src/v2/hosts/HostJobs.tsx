import type { ComputeHost, ComputeJob } from "@drone/shared";
import { useT } from "../../i18n";
import { useComputeStore } from "../../stores/compute";
import { askConfirm } from "../confirm-store";
import { type ChipTone, GroupLabel, StatusChip } from "../settings/parts";
import { extractPeakMemory, inferJobScheduler } from "./ComputePipelineDrawer";
import { isActiveJob, jobElapsed, jobPercent } from "./host-model";

const JOB_TONE: Record<ComputeJob["state"], ChipTone> = {
	running: "working",
	queued: "warn",
	succeeded: "ok",
	failed: "err",
	cancelled: "idle",
	unknown: "idle",
};

function tailPreview(text: string | undefined): string | null {
	if (!text) return null;
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	return lines.at(-1) ?? null;
}

function JobRow({
	job,
	host,
	nowMs,
	selected,
	onSelect,
	onRefresh,
}: {
	job: ComputeJob;
	host?: ComputeHost;
	nowMs: number;
	selected: boolean;
	onSelect: () => void;
	onRefresh: () => void;
}) {
	const t = useT();
	const log = useComputeStore((s) => s.logsByJob[job.id]?.text);
	const name = job.label ?? job.id;
	const elapsed = jobElapsed(job, nowMs);
	const pct = jobPercent(job);
	const scheduler = inferJobScheduler(job, host);
	const peakMem = extractPeakMemory(job);
	const tail = tailPreview(log);
	const meta = [
		job.progress?.stage,
		elapsed && t("panel.compute.v2.elapsed", { time: elapsed }),
		peakMem && `${t("panel.compute.v2.drawer.peakMem")} ${peakMem}`,
		t("panel.compute.v2.budget", { hours: job.budget.coreHours }),
		job.sessionId && t("panel.compute.v2.fromSession"),
	].filter(Boolean);

	const cancel = async () => {
		const ok = await askConfirm({
			title: t("panel.compute.v2.cancelTitle", { name }),
			body: t("panel.compute.v2.cancelBody"),
			confirmLabel: t("panel.compute.v2.cancel"),
			danger: true,
		});
		if (ok) await useComputeStore.getState().cancelJob(job.id);
	};

	return (
		<div className={`v2-host-job${selected ? " is-selected" : ""}`} data-testid="v2-host-job">
			<div className="v2-host-job-row">
				<div className="v2-host-job-main">
					<div className="v2-host-job-title">
						<span className="truncate">{name}</span>
						<StatusChip tone={JOB_TONE[job.state]}>
							{t(`panel.compute.v2.drawer.phase.${job.state}`)}
						</StatusChip>
						<span className="v2-job-sched-badge v2-host-mono">
							{t(`panel.compute.v2.drawer.scheduler.${scheduler}`)}
						</span>
					</div>
					<div className="v2-host-job-meta v2-host-mono">{meta.join(" · ")}</div>
					{job.state === "running" && (
						<div className="v2-host-jobbar">
							<progress
								className="v2-job-progress"
								aria-label={name}
								value={pct}
								max={pct !== undefined ? 100 : undefined}
							/>
							{pct !== undefined && <span className="v2-host-mono">{pct}%</span>}
						</div>
					)}
					{tail && <div className="v2-job-tail v2-host-mono">{tail}</div>}
				</div>
				<div className="v2-host-job-actions">
					<button type="button" className="v2-host-btn" onClick={onSelect}>
						{selected ? t("panel.compute.v2.hideLogs") : t("panel.compute.v2.drawer.inspect")}
					</button>
					<button type="button" className="v2-host-btn is-quiet" onClick={onRefresh}>
						{t("panel.compute.v2.drawer.refresh")}
					</button>
					{isActiveJob(job) && (
						<button type="button" className="v2-host-btn is-quiet" onClick={() => void cancel()}>
							{t("panel.compute.v2.cancel")}
						</button>
					)}
				</div>
			</div>
		</div>
	);
}

/** 科研计算作业队列：展示调度器类型、阶段徽标、耗时与尾部日志预览；点击在 WorkbenchShell 同图层右栏展开详情。 */
export function HostJobs({
	jobs,
	host,
	selectedJobId,
	onSelectJob,
	onRefreshJobs,
}: {
	jobs: ComputeJob[];
	host?: ComputeHost;
	selectedJobId?: string | null;
	onSelectJob?: (jobId: string | null) => void;
	onRefreshJobs?: () => void;
}) {
	const t = useT();
	const nowMs = Date.now();
	const refresh = onRefreshJobs ?? (() => void useComputeStore.getState().refreshJobs());
	return (
		<>
			<GroupLabel>
				<span className="v2-host-group">
					<span>{t("panel.compute.v2.jobsTitle")}</span>
					<span className="v2-host-mono">{t("panel.compute.v2.jobsCount", { count: jobs.length })}</span>
				</span>
			</GroupLabel>
			{jobs.length ? (
				<div className="v2-host-jobs">
					{jobs.map((job) => {
						const isSelected = selectedJobId === job.id;
						return (
							<JobRow
								key={job.id}
								job={job}
								host={host}
								nowMs={nowMs}
								selected={isSelected}
								onSelect={() => onSelectJob?.(isSelected ? null : job.id)}
								onRefresh={() => {
									refresh();
									void useComputeStore.getState().loadLogs(job.id);
								}}
							/>
						);
					})}
				</div>
			) : (
				<p className="v2-host-empty">{t("panel.compute.v2.noJobs")}</p>
			)}
		</>
	);
}
