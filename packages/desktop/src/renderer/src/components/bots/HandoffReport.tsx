import type {
	HandoffHistoryEntry,
	HandoffRecord,
	HandoffReport,
	HandoffStepStatus,
	HandoffVerdict,
} from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { useHandoffAttentionStore } from "../../stores/handoff-attention";
import { V2Button } from "../../v2/primitives";
import { BotText } from "./BotText";
import { formatRunTime } from "./bot-format";
import { HandoffCandidates } from "./HandoffCandidates";
import { EvidenceList } from "./HandoffEvidence";

const VERDICT_TONE: Record<HandoffVerdict, string> = {
	pass: "border-ok/50 text-ok",
	issue: "border-warn/60 text-warn",
	blocked: "border-err/50 text-err",
};
/** 宿主代记：虚线、灰色，和 bot 自己的结论一眼分开。 */
const HOST_TONE = "border-dashed border-ink-faint text-ink-dim";

function HostNote({ report }: { report: HandoffReport }) {
	const t = useT();
	return (
		<div className={`mt-2 rounded-lg border-2 p-2 ${HOST_TONE}`} data-testid="handoff-host-note">
			<p className="font-semibold text-ink">
				{t("handoffs.host.badge")} · {t("handoffs.host.title")}
			</p>
			{report.hostReason && (
				<p className="mt-1 text-ink-2">{t(`handoffs.host.reason.${report.hostReason}`)}</p>
			)}
			<p className="mt-1 text-[11px]">{t("handoffs.host.note")}</p>
		</div>
	);
}

/** 「我已处理」：宿主写进这份记录；失败时说明原因，按钮留着可以再点。 */
function HandledButton({ record }: { record: HandoffRecord }) {
	const t = useT();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const mark = () => {
		setBusy(true);
		setError(null);
		useHandoffAttentionStore
			.getState()
			.markHandled(record)
			.catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
			.finally(() => setBusy(false));
	};
	return (
		<div className="mt-2 flex flex-wrap items-center gap-2">
			<V2Button size="sm" variant="secondary" disabled={busy} onClick={mark}>
				{t("handoffs.waiting.handled")}
			</V2Button>
			<span className="text-[11px] text-ink-faint">{t("handoffs.waiting.handledHint")}</span>
			{error && (
				<span className="w-full text-[11px] text-err" role="alert">
					{t("handoffs.waiting.handledFailed", { detail: error })}
				</span>
			)}
		</div>
	);
}

function Questions({ record }: { record: HandoffRecord }) {
	const t = useT();
	const waiting = useHandoffAttentionStore((s) => record.handoffId in s.waiting);
	const questions = record.report?.questions ?? [];
	if (questions.length === 0) return null;
	return (
		<section
			className="mt-2 rounded-lg border border-warn/50 bg-warn/5 p-2"
			aria-label={t("handoffs.report.questions")}
		>
			<p className="font-semibold text-warn">{t("handoffs.report.questions")}</p>
			<ol className="mt-1 list-decimal space-y-1 pl-5 text-ink-2">
				{questions.map((question) => (
					<li key={question.id}>
						<BotText text={question.question} />
						{question.reason && (
							<span className="block text-[11px] text-ink-faint">
								{t("handoffs.report.questionReason")}
								<BotText text={question.reason} />
							</span>
						)}
					</li>
				))}
			</ol>
			{waiting ? (
				<HandledButton record={record} />
			) : (
				record.handled && (
					<p className="mt-1 text-[11px] text-ink-faint">{t("handoffs.waiting.handledDone")}</p>
				)
			)}
		</section>
	);
}

function HistoryEntry({ entry, index }: { entry: HandoffHistoryEntry; index: number }) {
	const t = useT();
	const host = entry.author === "host";
	return (
		<li className="rounded border border-border/60 px-2 py-1">
			<span className="font-medium text-ink-2">
				{t("handoffs.history.entry", { n: index + 1, time: formatRunTime(entry.submittedAt) })}
			</span>{" "}
			<span className={`rounded-full border px-2 ${host ? HOST_TONE : VERDICT_TONE[entry.verdict]}`}>
				{host ? t("handoffs.host.badge") : t(`handoffs.verdict.${entry.verdict}`)}
			</span>
			<span className="block text-ink-faint">
				{host && entry.hostReason
					? t(`handoffs.host.reason.${entry.hostReason}`)
					: t("handoffs.history.counts", { evidence: entry.evidenceCount, dropped: entry.droppedFindings })}
			</span>
			{!host && <BotText text={entry.summary} limit={200} className="block text-ink-2" />}
		</li>
	);
}

/** 提交过不止一次或结论改过：标出来，可展开看历次提交。 */
function HandoffHistory({ record }: { record: HandoffRecord }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const count = record.history.length;
	if (count <= 1 && !record.verdictChanged) return null;
	return (
		<div className="mt-2 text-[11px]">
			<div className="flex flex-wrap items-center gap-2">
				{record.verdictChanged && (
					<span className="rounded-full border border-warn/60 px-2 text-warn">
						{t("handoffs.history.changed")}
					</span>
				)}
				<span className="text-ink-dim">{t("handoffs.history.times", { count })}</span>
				<button
					type="button"
					className="rounded px-1 text-ink-faint hover:bg-hover hover:text-ink"
					aria-expanded={open}
					onClick={() => setOpen((value) => !value)}
				>
					{open ? t("handoffs.history.hide") : t("handoffs.history.show")}
				</button>
			</div>
			{open && (
				<ol className="mt-1 space-y-1">
					{record.history.map((entry, index) => (
						<HistoryEntry key={entry.submittedAt} entry={entry} index={index} />
					))}
				</ol>
			)}
		</div>
	);
}

const STEP_TONE: Record<HandoffStepStatus, string> = {
	done: "border-ok/50 text-ok",
	skipped: "border-border text-ink-dim",
	blocked: "border-err/50 text-err",
};

function ReportSteps({ report }: { report: HandoffReport }) {
	const t = useT();
	const steps = report.steps ?? [];
	const summary = report.stepsSummary;
	if (!steps.length && !summary?.incomplete) return null;
	const ordered = steps.toSorted((a, b) => a.n - b.n);
	return (
		<div className="mt-2" data-testid="handoff-report-steps">
			<p className="text-[11px] text-ink-faint">{t("handoffs.report.steps")}</p>
			{summary?.incomplete && (
				<div
					className="mt-1 rounded border border-warn/50 bg-warn/5 px-2 py-1 text-[11px] text-warn"
					role="alert"
					data-testid="handoff-steps-incomplete"
				>
					{summary.missingSteps?.length
						? t("handoffs.report.stepsIncompleteMissing", {
								steps: summary.missingSteps.map((n) => `#${n}`).join(", "),
							})
						: (summary.incompleteReason ?? t("handoffs.report.stepsIncomplete"))}
				</div>
			)}
			{ordered.length > 0 && (
				<ol className="mt-1 space-y-1 text-ink-2">
					{ordered.map((step) => (
						<li key={step.n} className="flex items-start gap-2 text-[11px]" data-testid="handoff-step-row">
							<span className="shrink-0 font-mono text-ink-faint">#{step.n}</span>
							<span className={`shrink-0 rounded-full border px-2 leading-4 ${STEP_TONE[step.status]}`}>
								{t(`handoffs.report.stepStatus.${step.status}`)}
							</span>
							{step.note && <BotText text={step.note} className="min-w-0 flex-1 text-ink-2" />}
						</li>
					))}
				</ol>
			)}
		</div>
	);
}

/** 回报：bot 交的（结论、摘要、依据、意见、等你定、没被采纳的意见数）或宿主代记；还没回报时说明正在工作或没做成。 */
export function HandoffReportBlock({ record, running }: { record: HandoffRecord; running: boolean }) {
	const t = useT();
	const report = record.report;
	if (!report)
		return (
			<p className="mt-2 text-ink-dim">
				{running ? t("handoffs.report.working") : t("handoffs.report.noReport")}
			</p>
		);
	if (report.author === "host")
		return (
			<>
				<HostNote report={report} />
				<HandoffHistory record={record} />
			</>
		);
	return (
		<>
			<div className="mt-3 border-t border-border pt-3" data-testid="handoff-report">
				<p
					className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${VERDICT_TONE[report.verdict]}`}
				>
					{t("handoffs.report.title", { result: t(`handoffs.verdict.${report.verdict}`) })}
				</p>
				<BotText text={report.summary} className="mt-1 block text-ink-2" />
				<ReportSteps report={report} />
				<EvidenceList items={report.evidence} cwd={record.projectDir} />
				{report.findings.length > 0 && (
					<div className="mt-2">
						<p className="text-[11px] text-ink-faint">{t("handoffs.report.findings")}</p>
						<ol className="mt-0.5 list-decimal space-y-2 pl-5 text-ink-2">
							{report.findings.map((finding, index) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: 意见没有编号，顺序固定
								<li key={index}>
									<BotText text={finding.summary} />
									<EvidenceList items={finding.evidence} cwd={record.projectDir} />
								</li>
							))}
						</ol>
					</div>
				)}
				{report.droppedFindings > 0 && (
					<p className="mt-2 text-[11px] text-ink-dim">
						{t("handoffs.report.dropped", { count: report.droppedFindings })}
					</p>
				)}
			</div>
			<HandoffCandidates record={record} />
			<Questions record={record} />
			<HandoffHistory record={record} />
		</>
	);
}
