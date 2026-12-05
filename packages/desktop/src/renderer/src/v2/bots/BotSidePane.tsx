import type { BotRunRecord, MemoryEntries, WaitRecord } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { formatClock } from "../../lib/format";
import { type BotRow, useBotsStore } from "../../stores/bots";

function useBotRuns(row: BotRow): BotRunRecord[] {
	const fallback = useBotsStore((s) => s.lastRuns[row.key] ?? null);
	const [runs, setRuns] = useState<BotRunRecord[]>(() => (fallback ? [fallback] : []));
	useEffect(() => {
		let live = true;
		const pi = getPi();
		if (typeof pi.listBotRuns !== "function") {
			setRuns(fallback ? [fallback] : []);
			return;
		}
		pi.listBotRuns({ botId: row.bot.id, limit: 8 })
			.then((page) => {
				if (!live) return;
				if (page.runs.length > 0) setRuns(page.runs);
				else setRuns(fallback ? [fallback] : []);
			})
			.catch(() => {
				if (live) setRuns(fallback ? [fallback] : []);
			});
		return () => {
			live = false;
		};
	}, [row.bot.id, fallback]);
	return runs;
}

function useBotWaits(botId: string): WaitRecord[] {
	const [waits, setWaits] = useState<WaitRecord[]>([]);
	useEffect(() => {
		let live = true;
		const pi = getPi();
		if (typeof pi.listWaits !== "function") {
			setWaits([]);
			return;
		}
		pi.listWaits({ botId, status: "armed" })
			.then((list) => {
				if (live) setWaits(list);
			})
			.catch(() => {
				if (live) setWaits([]);
			});
		return () => {
			live = false;
		};
	}, [botId]);
	return waits;
}

function useBotMemorySummary(cwd: string | null): MemoryEntries | null {
	const [entries, setEntries] = useState<MemoryEntries | null>(null);
	useEffect(() => {
		let live = true;
		const pi = getPi();
		if (typeof pi.memoryEntries !== "function") {
			setEntries(null);
			return;
		}
		pi.memoryEntries(cwd ?? "")
			.then((data) => {
				if (live) setEntries(data);
			})
			.catch(() => {
				if (live) setEntries(null);
			});
		return () => {
			live = false;
		};
	}, [cwd]);
	return entries;
}

function runTone(status: BotRunRecord["status"]): string {
	if (status === "done") return "is-done";
	if (status === "running") return "is-running";
	if (status === "error") return "is-error";
	return "is-aborted";
}

/**
 * Bot 设置页宽屏右侧辅助栏：展示选中 Bot 的最近运行记录（准确区分失败/完成）、日程与等待事件、记忆范围摘要。
 */
export function BotSidePane({ row, cwd }: { row: BotRow; cwd: string | null }) {
	const t = useT();
	const runs = useBotRuns(row);
	const waits = useBotWaits(row.bot.id);
	const memory = useBotMemorySummary(cwd);
	const globalEntries = memory?.global ?? [];
	const projectEntries = (memory?.projectAvailable ? memory.project : null) ?? [];
	const previewEntries = [...projectEntries, ...globalEntries].slice(0, 4);

	return (
		<div className="v2-side-pane" data-testid="v2-bot-side-pane">
			<section className="v2-side-section" data-testid="v2-bot-side-runs">
				<div className="v2-side-head">
					<span>{t("bots.v2.side.runsTitle")}</span>
					<span className="v2-side-count">{runs.length}</span>
				</div>
				{runs.length > 0 ? (
					<ul className="v2-side-list">
						{runs.map((run) => (
							<li key={run.runId} className="v2-side-row" data-run-status={run.status}>
								<div className="v2-side-row-top">
									<span className={`v2-side-badge ${runTone(run.status)}`}>
										{t(`bots.v2.side.runStatus.${run.status}`)}
									</span>
									<span className="v2-side-time">{formatClock(run.startedAt)}</span>
								</div>
								{run.error && (
									<p className="v2-side-row-err" title={run.error}>
										{run.error}
									</p>
								)}
							</li>
						))}
					</ul>
				) : (
					<p className="v2-side-empty">{t("bots.v2.side.runsEmpty")}</p>
				)}
			</section>

			<section className="v2-side-section" data-testid="v2-bot-side-schedules">
				<div className="v2-side-head">
					<span>{t("bots.v2.side.scheduleTitle")}</span>
					<span className="v2-side-count">{row.bot.schedule.length + waits.length}</span>
				</div>
				{row.bot.schedule.length > 0 || waits.length > 0 ? (
					<ul className="v2-side-list">
						{row.bot.schedule.map((entry) => (
							<li
								key={`${entry.name}-${entry.time}`}
								className={`v2-side-row${entry.enabled ? "" : " is-off"}`}
							>
								<div className="v2-side-row-top">
									<span className="v2-side-row-title" title={entry.name}>
										{entry.name}
									</span>
									<span className="v2-side-time">{entry.time}</span>
								</div>
							</li>
						))}
						{waits.map((wait) => (
							<li key={wait.id} className="v2-side-row">
								<div className="v2-side-row-top">
									<span className="v2-side-badge is-running">{t("bots.v2.side.waitsLabel")}</span>
									{wait.eventTopic && <span className="v2-side-time">{wait.eventTopic}</span>}
								</div>
								<p className="v2-side-row-sub" title={wait.prompt}>
									{wait.prompt}
								</p>
							</li>
						))}
					</ul>
				) : (
					<p className="v2-side-empty">{t("bots.v2.side.scheduleEmpty")}</p>
				)}
			</section>

			<section className="v2-side-section" data-testid="v2-bot-side-memory">
				<div className="v2-side-head">
					<span>{t("bots.v2.side.memoryTitle")}</span>
					<span className="v2-side-count">{globalEntries.length + projectEntries.length}</span>
				</div>
				<p className="v2-side-meta">
					{t("bots.v2.side.memoryCounts", {
						global: globalEntries.length,
						project: projectEntries.length,
					})}
				</p>
				{previewEntries.length > 0 ? (
					<ul className="v2-side-list">
						{previewEntries.map((entry) => (
							<li
								key={`${entry.layer}:${entry.ref.kind === "file" ? entry.ref.file : entry.title}`}
								className="v2-side-row"
							>
								<span className="v2-side-row-title" title={entry.title}>
									{entry.title}
								</span>
							</li>
						))}
					</ul>
				) : (
					<p className="v2-side-empty">{t("bots.v2.side.memoryEmpty")}</p>
				)}
			</section>
		</div>
	);
}
