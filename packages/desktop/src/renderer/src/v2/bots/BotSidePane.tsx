import type { BotRunRecord, WaitRecord } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { formatClock } from "../../lib/format";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { type ChipTone, StatusChip } from "../primitives";
import { type BotDocTarget, SoulDoc, UnifiedMemoryDoc } from "./BotSideDocPane";
import { type BotMemory, BotSideMemorySection, docCounts } from "./BotSideMemorySection";

/** 右栏要用到的 SOUL.md：正文、是否只读与保存（内置 Bot 保存时自动先复制成用户版）。 */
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

function runTone(status: BotRunRecord["status"]): ChipTone {
	if (status === "done") return "ok";
	if (status === "running") return "working";
	if (status === "error") return "err";
	return "idle";
}

type OpenRunOutcome = "opened-child" | "opened-parent" | "unavailable";

async function openSessionById(
	sessionId: string | undefined,
	allSessions?: readonly { sessionId: string; sessionFile?: string }[],
): Promise<boolean> {
	if (!sessionId) return false;
	const sessions = useSessionsStore.getState();
	if (sessions.sessions.some((s) => s.sessionId === sessionId)) {
		sessions.switchSession(sessionId);
		useUiStore.getState().setView("chat");
		return true;
	}
	const meta = allSessions?.find((s) => s.sessionId === sessionId);
	if (meta?.sessionFile) {
		await sessions.openFromHistory(meta.sessionFile);
		useUiStore.getState().setView("chat");
		return true;
	}
	return false;
}

async function openRunSession(run: BotRunRecord): Promise<OpenRunOutcome> {
	const sessions = useSessionsStore.getState();
	const pi = getPi();
	try {
		if (await openSessionById(run.childSessionId)) return "opened-child";
		if (run.sessionFile) {
			await sessions.openFromHistory(run.sessionFile);
			useUiStore.getState().setView("chat");
			return "opened-child";
		}
		const all = typeof pi?.listAllSessions === "function" ? await pi.listAllSessions().catch(() => []) : [];
		if (await openSessionById(run.childSessionId, all)) return "opened-child";
		if (await openSessionById(run.parentSessionId, all)) {
			pushToast("info", "bots.v2.side.openedParentSession");
			return "opened-parent";
		}
		return "unavailable";
	} catch (error) {
		pushToast("error", "bots.v2.side.runOpenFailed", error instanceof Error ? error.message : String(error));
		return "unavailable";
	}
}

function RunDetailCard({ run }: { run: BotRunRecord }) {
	const t = useT();
	const timeRange = run.endedAt
		? `${formatClock(run.startedAt)} – ${formatClock(run.endedAt)}`
		: formatClock(run.startedAt);
	return (
		<div
			className="mt-2 flex flex-col gap-1 rounded-lg border border-border bg-canvas px-3 py-2 text-[11.5px] leading-relaxed text-ink-2"
			data-testid={`v2-bot-run-detail-${run.runId}`}
		>
			<div className="flex items-center justify-between gap-2">
				<StatusChip tone={runTone(run.status)}>{t(`bots.v2.side.runStatus.${run.status}`)}</StatusChip>
				<span className="v2-side-time tabular-nums">{timeRange}</span>
			</div>
			{run.task?.trim() && (
				<div>
					<span className="text-ink-faint">{t("bots.v2.side.runDetailTask")}: </span>
					<span>{run.task.trim()}</span>
				</div>
			)}
			{run.summary?.trim() && (
				<div>
					<span className="text-ink-faint">{t("bots.v2.side.runDetailSummary")}: </span>
					<span>{run.summary.trim()}</span>
				</div>
			)}
			{run.error?.trim() && (
				<div className="text-err">
					<span className="font-medium">{t("bots.v2.side.runDetailError")}: </span>
					<span>{run.error.trim()}</span>
				</div>
			)}
			{run.projectDir && (
				<div className="truncate font-mono text-[11px] text-ink-faint" title={run.projectDir}>
					{t("bots.v2.side.runDetailCwd")}: {run.projectDir}
				</div>
			)}
			{!run.task?.trim() && !run.summary?.trim() && !run.error?.trim() && (
				<p className="m-0 text-ink-faint">{t("bots.v2.side.runDetailNoSession")}</p>
			)}
		</div>
	);
}

function RunRow({
	run,
	expanded,
	onToggleDetail,
}: {
	run: BotRunRecord;
	expanded: boolean;
	onToggleDetail: () => void;
}) {
	const t = useT();
	const statusLabel = t(`bots.v2.side.runStatus.${run.status}`);
	const taskTitle = run.task?.trim() || run.summary?.trim() || statusLabel;
	const summaryText =
		run.summary?.trim() && run.summary.trim() !== taskTitle ? run.summary.trim() : undefined;

	const handleClick = async () => {
		const outcome = await openRunSession(run);
		if (outcome === "unavailable") onToggleDetail();
	};

	return (
		<li className="v2-side-row" data-run-status={run.status}>
			<button
				type="button"
				className="v2-side-file-btn v2-side-run-btn"
				aria-expanded={expanded}
				data-testid={`v2-bot-run-btn-${run.runId}`}
				onClick={() => void handleClick()}
			>
				<div className="v2-side-row-top">
					<span className="v2-side-row-title" title={taskTitle}>
						{taskTitle}
					</span>
					<span className="v2-side-time">{formatClock(run.startedAt)}</span>
				</div>
				<div className="v2-side-run-meta">
					<StatusChip tone={runTone(run.status)}>{statusLabel}</StatusChip>
					{summaryText && (
						<span className="v2-side-row-sub" title={summaryText}>
							{summaryText}
						</span>
					)}
				</div>
				{run.error && (
					<p className="v2-side-row-err" title={run.error}>
						{run.error}
					</p>
				)}
			</button>
			{expanded && <RunDetailCard run={run} />}
		</li>
	);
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
	const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
	if (docTarget?.kind === "soul" && soul)
		return (
			<SoulDoc
				prompt={soul.prompt}
				readOnly={soul.readOnly}
				onSave={soul.save}
				onBack={() => onDocTarget(null)}
			/>
		);
	if (docTarget?.kind === "memory-doc")
		return (
			<UnifiedMemoryDoc
				key={docTarget.scope}
				scope={docTarget.scope}
				memory={memory}
				onBack={() => onDocTarget(null)}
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
						SOUL.md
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
				onOpen={(scope) => onDocTarget({ kind: "memory-doc", scope })}
			/>

			<section className="v2-side-section" data-testid="v2-bot-side-runs">
				<div className="v2-side-head">
					<span>{t("bots.v2.side.runsTitle")}</span>
					<span className="v2-side-count">{runs.length}</span>
				</div>
				{runs.length > 0 ? (
					<ul className="v2-side-list">
						{runs.map((run) => (
							<RunRow
								key={run.runId}
								run={run}
								expanded={expandedRunId === run.runId}
								onToggleDetail={() => setExpandedRunId((prev) => (prev === run.runId ? null : run.runId))}
							/>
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
									<StatusChip tone="working">{t("bots.v2.side.waitsLabel")}</StatusChip>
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
