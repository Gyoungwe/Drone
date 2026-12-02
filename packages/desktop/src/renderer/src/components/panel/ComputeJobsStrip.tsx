import type { ComputeJob } from "@drone/shared";
import { type MessageKey, useT } from "../../i18n";

function statusTone(status: string): string {
	if (status === "succeeded") return "text-ok";
	if (status === "running" || status === "queued") return "text-warn";
	if (status === "failed") return "text-err";
	return "text-ink-dim";
}

function JobCard({
	job,
	onCancel,
	onSelect,
	onOpenMultiqc,
}: {
	job: ComputeJob;
	onCancel: () => void;
	onSelect: () => void;
	onOpenMultiqc: (path: string) => void;
}) {
	const t = useT();
	const progress = job.progress;
	const taskCount =
		progress?.completedTasks !== undefined && progress?.totalTasks !== undefined
			? `${progress.completedTasks}/${progress.totalTasks}`
			: null;
	const multiqcPath = progress?.multiqcPath;
	return (
		<li
			className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-canvas/50 px-4 py-3"
			data-testid={`compute-job-${job.id}`}
		>
			<div className="min-w-0 flex-1">
				<div className="flex items-center gap-2">
					<button
						type="button"
						className="truncate text-left text-[12px] font-medium text-ink hover:underline"
						onClick={onSelect}
					>
						{job.label || job.id}
					</button>
					<span className={`text-[11px] font-medium ${statusTone(job.state)}`}>
						{t(`panel.compute.status.${job.state}` as MessageKey)}
					</span>
				</div>
				<p className="mt-0.5 truncate text-[11px] text-ink-faint">
					{job.hostId}
					{taskCount ? ` · ${t("panel.compute.runCard.tasks", { count: taskCount })}` : ""}
					{job.artifacts.length > 0
						? ` · ${t("panel.compute.runCard.artifacts", { count: job.artifacts.length })}`
						: ""}
				</p>
			</div>
			<div className="flex shrink-0 items-center gap-2">
				{multiqcPath && (
					<button type="button" className="panel-action" onClick={() => onOpenMultiqc(multiqcPath)}>
						{t("panel.compute.runCard.openMultiqc")}
					</button>
				)}
				{(job.state === "queued" || job.state === "running") && (
					<button type="button" className="panel-action" onClick={onCancel}>
						{t("panel.compute.cancel")}
					</button>
				)}
			</div>
		</li>
	);
}

/** 紧凑作业与终端区：无作业时仅占单行提示，确保整个主机页在一屏内看完（#19）。 */
export function ComputeJobsStrip({
	jobs,
	selectedJobId,
	selectedLogText,
	terminal,
	terminalInput,
	onSelectJob,
	onCancelJob,
	onOpenMultiqc,
	onTerminalInputChange,
	onSendTerminal,
	onCloseTerminal,
}: {
	jobs: ComputeJob[];
	selectedJobId: string | null;
	selectedLogText?: string;
	terminal?: { id: string; state: string; output: string };
	terminalInput: string;
	onSelectJob: (jobId: string) => void;
	onCancelJob: (jobId: string) => void;
	onOpenMultiqc: (path: string) => void;
	onTerminalInputChange: (value: string) => void;
	onSendTerminal: () => void;
	onCloseTerminal: (id: string) => void;
}) {
	const t = useT();
	return (
		<section className="rounded-2xl border border-border bg-surface p-5 shadow-soft">
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-[14px] font-semibold text-ink">{t("panel.compute.jobs")}</h3>
				<span className="rounded-full bg-hover px-2 py-0.5 text-[11px] tabular-nums text-ink-dim">
					{jobs.length}
				</span>
			</div>
			{jobs.length > 0 ? (
				<ul className="mt-3 space-y-2">
					{jobs.map((job) => (
						<JobCard
							key={job.id}
							job={job}
							onCancel={() => onCancelJob(job.id)}
							onOpenMultiqc={onOpenMultiqc}
							onSelect={() => onSelectJob(job.id)}
						/>
					))}
				</ul>
			) : (
				<p className="mt-2 text-[12px] text-ink-faint">{t("panel.compute.noJobs")}</p>
			)}
			{selectedJobId && (
				<pre className="mt-3 max-h-32 overflow-auto whitespace-pre-wrap rounded-lg bg-canvas p-3 text-xs text-ink">
					{selectedLogText || t("panel.compute.noLogs")}
				</pre>
			)}
			{terminal && (
				<div className="mt-4 rounded-xl border border-border bg-canvas p-3" data-testid="compute-terminal">
					<div className="mb-2 flex items-center justify-between text-xs text-ink-dim">
						<span>
							{t("panel.compute.terminal")} · {terminal.state}
						</span>
						<button type="button" className="panel-action" onClick={() => onCloseTerminal(terminal.id)}>
							{t("panel.compute.close")}
						</button>
					</div>
					<pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 text-xs text-ink">
						{terminal.output || t("panel.compute.terminalEmpty")}
					</pre>
					<div className="mt-2 flex gap-2">
						<input
							className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 py-1 text-xs text-ink"
							value={terminalInput}
							onChange={(event) => onTerminalInputChange(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter") onSendTerminal();
							}}
							placeholder={t("panel.compute.terminalPlaceholder")}
						/>
						<button type="button" className="panel-action" onClick={onSendTerminal}>
							{t("panel.compute.send")}
						</button>
					</div>
				</div>
			)}
		</section>
	);
}
