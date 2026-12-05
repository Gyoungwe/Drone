import type { BotRunRecord, WaitRecord } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { formatClock } from "../../lib/format";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { type BotDocTarget, MemoryDoc, SoulDoc } from "./BotSideDocPane";
import { type BotMemory, BotSideMemorySection, docCounts, memoryEntryKey } from "./BotSideMemorySection";

/** 右栏要用到的 soul.md：正文、是否只读与保存（内置 Bot 保存时自动先复制成用户版）。 */
export interface BotSoulDoc {
	prompt: string;
	readOnly: boolean;
	save: (prompt: string) => Promise<boolean>;
}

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

function runTone(status: BotRunRecord["status"]): string {
	if (status === "done") return "is-done";
	if (status === "running") return "is-running";
	if (status === "error") return "is-error";
	return "is-aborted";
}

/**
 * Bot 设置页宽屏右侧辅助栏：顶置 soul.md 入口与记忆条目（标题即超链接），其下最近运行、日程与等待；
 * 点开 soul.md 或记忆时整栏换成同一套 Markdown 渲染 / 编辑 / 保存检视器（BotSideDocPane）。
 */
export function BotSidePane({
	row,
	cwd,
	soul,
	memory,
	docTarget,
	onDocTarget,
	memoryFocus,
}: {
	row: BotRow;
	cwd: string | null;
	soul: BotSoulDoc | null;
	memory: BotMemory;
	docTarget: BotDocTarget | null;
	onDocTarget: (next: BotDocTarget | null) => void;
	memoryFocus: number;
}) {
	const t = useT();
	const runs = useBotRuns(row);
	const waits = useBotWaits(row.bot.id);
	if (docTarget?.kind === "soul" && soul)
		return (
			<SoulDoc
				prompt={soul.prompt}
				readOnly={soul.readOnly}
				onSave={soul.save}
				onBack={() => onDocTarget(null)}
			/>
		);
	if (docTarget && docTarget.kind !== "soul")
		return (
			<MemoryDoc
				key={docTarget.kind === "memory" ? memoryEntryKey(docTarget.entry) : "create"}
				target={docTarget}
				memory={memory}
				onTarget={onDocTarget}
			/>
		);

	return (
		<div className="v2-side-pane" data-testid="v2-bot-side-pane">
			<section className="v2-side-section" data-testid="v2-bot-side-soul">
				<div className="v2-side-head">
					<span>{t("bots.v2.side.soulOpen")}</span>
				</div>
				<div className="v2-side-row-top">
					<button
						type="button"
						className="v2-side-link v2-bot-soul-link"
						title={t("bots.v2.soulLinkTitle")}
						onClick={() => onDocTarget({ kind: "soul" })}
					>
						soul.md
					</button>
					{soul && (
						<span className="v2-side-time tabular-nums">
							{t("bots.v2.soulCount", docCounts(soul.prompt))}
						</span>
					)}
				</div>
			</section>

			<BotSideMemorySection
				cwd={cwd}
				memory={memory}
				focusSignal={memoryFocus}
				onOpen={(entry) => onDocTarget({ kind: "memory", entry })}
				onCreate={() => onDocTarget({ kind: "memory-create", projectAvailable: memory.projectAvailable })}
			/>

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
		</div>
	);
}
