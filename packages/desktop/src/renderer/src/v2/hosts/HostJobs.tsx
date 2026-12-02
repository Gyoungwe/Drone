import type { ComputeJob } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { useComputeStore } from "../../stores/compute";
import { askConfirm } from "../confirm-store";
import { type ChipTone, GroupLabel, StatusChip } from "../settings/parts";
import { isActiveJob, jobElapsed, jobPercent } from "./host-model";

const JOB_TONE: Record<ComputeJob["state"], ChipTone> = {
	running: "working",
	queued: "warn",
	succeeded: "ok",
	failed: "err",
	cancelled: "idle",
	unknown: "idle",
};

/** 运行中作业的 2px 流光进度（有任务计数才画实际比例，否则只流动不标百分比） */
function JobStream({ pct }: { pct: number | undefined }) {
	return (
		<div className="v2-host-jobbar">
			<div className="v2-host-jobbar-rail" role="progressbar" aria-valuenow={pct}>
				<span className="v2-host-jobbar-fill" style={{ width: `${pct ?? 100}%` }}>
					<span className="v2-host-jobbar-flow" />
				</span>
			</div>
			{pct !== undefined && <span className="v2-host-mono">{pct}%</span>}
		</div>
	);
}

function JobRow({ job, nowMs }: { job: ComputeJob; nowMs: number }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const log = useComputeStore((s) => s.logsByJob[job.id]?.text);
	const name = job.label ?? job.id;
	const elapsed = jobElapsed(job, nowMs);
	const meta = [
		job.progress?.stage,
		elapsed && t("panel.compute.v2.elapsed", { time: elapsed }),
		t("panel.compute.v2.budget", { hours: job.budget.coreHours }),
		job.sessionId && t("panel.compute.v2.fromSession"),
	].filter(Boolean);
	const toggleLogs = () => {
		if (!open) void useComputeStore.getState().loadLogs(job.id);
		setOpen(!open);
	};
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
		<div className="v2-host-job" data-testid="v2-host-job">
			<div className="v2-host-job-row">
				<div className="v2-host-job-main">
					<div className="v2-host-job-title">
						<span className="truncate">{name}</span>
						<StatusChip tone={JOB_TONE[job.state]}>{t(`panel.compute.v2.job.${job.state}`)}</StatusChip>
					</div>
					<div className="v2-host-job-meta v2-host-mono">{meta.join(" · ")}</div>
					{job.state === "running" && <JobStream pct={jobPercent(job)} />}
				</div>
				<div className="v2-host-job-actions">
					<button type="button" className="v2-host-btn" onClick={toggleLogs}>
						{open ? t("panel.compute.v2.hideLogs") : t("panel.compute.v2.logs")}
					</button>
					{isActiveJob(job) && (
						<button type="button" className="v2-host-btn is-quiet" onClick={() => void cancel()}>
							{t("panel.compute.v2.cancel")}
						</button>
					)}
				</div>
			</div>
			{open && <pre className="v2-code-block v2-host-log">{log || t("panel.compute.v2.noLogs")}</pre>}
		</div>
	);
}

/** 科研计算作业队列：进行中在前；日志按需拉取（store.loadLogs，之后由 onLogChunk 追加） */
export function HostJobs({ jobs }: { jobs: ComputeJob[] }) {
	const t = useT();
	const nowMs = Date.now();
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
					{jobs.map((job) => (
						<JobRow key={job.id} job={job} nowMs={nowMs} />
					))}
				</div>
			) : (
				<p className="v2-host-empty">{t("panel.compute.v2.noJobs")}</p>
			)}
		</>
	);
}
