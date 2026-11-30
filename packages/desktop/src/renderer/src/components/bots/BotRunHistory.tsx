import type { BotRunRecord } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useHandoffAttentionStore } from "../../stores/handoff-attention";
import { InlineSubagentTranscript } from "../chat/InlineSubagentTranscript";
import { SubagentRunCard } from "../chat/SubagentRunCard";
import { Button } from "../ui/Button";
import { botRunToRunUi, formatRunTime } from "./bot-format";
import { HandoffBadges, HandoffCard } from "./HandoffCard";
import { useHandoff } from "./use-handoff";

const PAGE = 20;

const STATUS_TONE: Record<BotRunRecord["status"], string> = {
	running: "text-accent",
	done: "text-ok",
	error: "text-err",
	aborted: "text-ink-faint",
	interrupted: "text-err",
};

function RunItem({ run }: { run: BotRunRecord }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const handoff = useHandoff(run.handoffId);
	const waiting = useHandoffAttentionStore((s) => !!run.handoffId && run.handoffId in s.waiting);
	const [briefOpen, setBriefOpen] = useState<boolean | null>(null);
	const showBrief = briefOpen ?? waiting;
	const ui = botRunToRunUi(run);
	return (
		<li className="rounded-xl border border-border/70 bg-surface/40 px-3 py-2" data-run={run.runId}>
			<div className="flex flex-wrap items-center gap-2 text-[12px]">
				<span className="font-medium text-ink">
					{t("bots.runs.heading", { time: formatRunTime(run.startedAt) })}
				</span>
				<span className={STATUS_TONE[run.status]}>{t(`bots.runs.status.${run.status}`)}</span>
				<span className="text-[11px] text-ink-faint" title={run.projectDir ?? undefined}>
					{run.projectDir
						? t("bots.runs.project", { dir: run.projectDir.split(/[\\/]/u).pop() ?? run.projectDir })
						: t("bots.runs.noProject")}
				</span>
				{handoff.state === "ready" && <HandoffBadges record={handoff.record} />}
				{run.handoffId && (
					<button
						type="button"
						className="rounded px-2 text-[11px] text-ink-dim hover:bg-hover"
						aria-expanded={showBrief}
						onClick={() => setBriefOpen(!showBrief)}
					>
						{showBrief ? t("handoffs.card.hide") : t("handoffs.card.show")}
					</button>
				)}
				{run.status !== "running" && run.sessionFile && (
					<button
						type="button"
						className="ml-auto rounded px-2 text-[11px] text-ink-dim hover:bg-hover"
						aria-expanded={open}
						onClick={() => setOpen((value) => !value)}
					>
						{open ? t("bots.runs.hideConversation") : t("bots.runs.showConversation")}
					</button>
				)}
			</div>
			{run.error && (
				<p className="mt-1 text-[11px] break-words text-err">{t("bots.runs.reason", { error: run.error })}</p>
			)}
			{showBrief && <HandoffCard handoff={handoff} running={run.status === "running"} />}
			{run.status === "running" && <SubagentRunCard runs={[ui]} />}
			{open && <InlineSubagentTranscript run={ui} />}
		</li>
	);
}

/** 某个 bot 的历次工作（运行索引，新到旧分页）。 */
export function BotRunHistory({ botId }: { botId: string }) {
	const t = useT();
	const [runs, setRuns] = useState<BotRunRecord[]>([]);
	const [total, setTotal] = useState(0);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const loadPage = useCallback(
		async (offset: number) => {
			setLoading(true);
			setError(null);
			try {
				const page = await getPi().listBotRuns({ botId, offset, limit: PAGE });
				setRuns((previous) => (offset === 0 ? page.runs : [...previous, ...page.runs]));
				setTotal(page.total);
			} catch (err) {
				setError(err instanceof Error ? err.message : String(err));
			} finally {
				setLoading(false);
			}
		},
		[botId],
	);

	useEffect(() => {
		setRuns([]);
		void loadPage(0);
	}, [loadPage]);

	return (
		<section className="mt-5" aria-label={t("bots.runs.title")}>
			<h3 className="text-[13px] font-semibold text-ink">{t("bots.runs.title")}</h3>
			<p className="mt-0.5 text-[11px] text-ink-faint">{t("bots.runs.note")}</p>
			{error && <p className="mt-2 text-[12px] text-err">{t("bots.runs.loadFailed", { error })}</p>}
			{!loading && !error && runs.length === 0 && (
				<p className="mt-2 text-[12px] text-ink-faint">{t("bots.runs.empty")}</p>
			)}
			<ul className="mt-2 space-y-2">
				{runs.map((run) => (
					<RunItem key={run.runId} run={run} />
				))}
			</ul>
			{loading && <p className="mt-2 text-[12px] text-ink-faint">{t("bots.runs.loading")}</p>}
			{!loading && runs.length < total && (
				<Button size="sm" className="mt-2" onClick={() => void loadPage(runs.length)}>
					{t("bots.runs.more")}
				</Button>
			)}
		</section>
	);
}
