import type { SubagentRunUi } from "@drone/shared";
import { type CSSProperties, useEffect, useId, useMemo, useState } from "react";
import { SubagentAvatar } from "../../components/chat/SubagentAvatar";
import { useT } from "../../i18n";
import { ActionChip, PopoverCard, V2Button } from "../primitives";
import { BotChainInspectorModal } from "./BotChainInspectorModal";
import {
	extractChainNodesFromRuns,
	groupChainNodesByBot,
	mergeSubagentRunsByRunId,
} from "./chain-trajectory";

const STALE_AFTER_MS = 5 * 60_000;
type Translate = ReturnType<typeof useT>;

function asTimestamp(value: number | string | undefined): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string") return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function elapsedLabel(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function relativeLabel(ms: number, t: Translate): string {
	return ms < 60_000
		? t("subagentActivity.justNow")
		: t("subagentActivity.minutesAgo", { count: Math.floor(ms / 60_000) });
}

function runSummary(run: SubagentRunUi): string {
	return run.currentAction || run.task?.split(/[。！？!?\n]/u)[0]?.trim() || "";
}

function locateRun(runId: string): void {
	const card = [...document.querySelectorAll<HTMLElement>("[data-subagent-run-id]")].find(
		(element) => element.dataset.subagentRunId === runId,
	);
	if (!card) return;
	card.scrollIntoView({ behavior: "smooth", block: "center" });
	card.classList.add("is-targeted");
	window.setTimeout(() => card.classList.remove("is-targeted"), 1500);
}

function ActivePillTrigger({
	count,
	summary,
	stalled,
	open,
	anchorName,
	popoverId,
	t,
	onToggle,
}: {
	count: number;
	summary: string;
	stalled: boolean;
	open: boolean;
	anchorName: string;
	popoverId: string;
	t: Translate;
	onToggle: () => void;
}) {
	return (
		<ActionChip
			className={`v2-active-subagents-pill${stalled ? " is-stalled" : ""}`}
			style={{ anchorName } as CSSProperties}
			popoverTarget={popoverId}
			data-testid="active-subagents-trigger"
			aria-expanded={open}
			aria-label={t("subagentActivity.activeLabel", {
				count,
				task: stalled ? t("subagentActivity.stalledTask") : summary.slice(0, 100),
			})}
			onClick={onToggle}
			label={
				<span className="v2-active-subagents-label">
					<span className={`v2-active-subagents-dot${stalled ? " is-stalled" : ""}`} aria-hidden="true" />
					<span>{t("subagentActivity.activeCount", { count })}</span>
					{summary && <span className="v2-active-subagents-summary">· {summary}</span>}
					{stalled && (
						<span className="v2-active-subagents-warning">· {t("subagentActivity.stalledTask")}</span>
					)}
				</span>
			}
			trailing={<span aria-hidden="true">⌃</span>}
		/>
	);
}

function ActiveSubagentItem({
	run,
	now,
	t,
	onLocate,
	onInspect,
}: {
	run: SubagentRunUi;
	now: number;
	t: Translate;
	onLocate: (runId: string) => void;
	onInspect: (botId: string, runId: string) => void;
}) {
	const runId = run.runId ?? run.key;
	const botId = run.to ?? run.agent;
	const from = run.from ?? "main";
	const last = asTimestamp(run.lastActivityAt ?? run.startedAt);
	const started = asTimestamp(run.startedAt);
	const stalled = last != null && now - last >= STALE_AFTER_MS;
	const steps = run.stepCount
		? t("subagentActivity.steps", { count: run.stepCount })
		: t("subagentActivity.dispatched");
	return (
		<div className={`v2-active-subagents-item${stalled ? " is-stalled" : ""}`} key={runId}>
			<button type="button" className="v2-active-subagents-locate" onClick={() => onLocate(runId)}>
				<SubagentAvatar name={botId} state="running" />
				<span className="v2-active-subagents-item-main">
					<strong>
						{from} → {botId}
					</strong>
					<span>{run.currentAction || t("subagentActivity.dispatched")}</span>
					<span className="v2-active-subagents-meta">
						{steps}
						{started != null && ` · ${elapsedLabel(now - started)}`}
						{last != null && ` · ${relativeLabel(now - last, t)}`}
					</span>
				</span>
				{stalled && (
					<span className="v2-active-subagents-stalled-label">{t("subagentActivity.stalledShort")}</span>
				)}
			</button>
			<V2Button variant="link" size="xs" onClick={() => onInspect(botId, runId)}>
				{t("subagentActivity.openFullInspector")}
			</V2Button>
		</div>
	);
}

function ActiveSubagentsPopover({
	id,
	anchorName,
	open,
	active,
	now,
	t,
	onOpenChange,
	onLocate,
	onInspect,
}: {
	id: string;
	anchorName: string;
	open: boolean;
	active: readonly SubagentRunUi[];
	now: number;
	t: Translate;
	onOpenChange: (open: boolean) => void;
	onLocate: (runId: string) => void;
	onInspect: (botId: string, runId: string) => void;
}) {
	return (
		<PopoverCard
			id={id}
			mode="auto"
			anchorName={anchorName}
			placement="top-start"
			open={open}
			onOpenChange={onOpenChange}
			ariaLabel={t("subagentActivity.activeList")}
			className="v2-active-subagents-popover"
			testId="active-subagents-popover"
		>
			<div className="v2-active-subagents-list">
				{active.map((run) => (
					<ActiveSubagentItem
						key={run.runId ?? run.key}
						run={run}
						now={now}
						t={t}
						onLocate={onLocate}
						onInspect={onInspect}
					/>
				))}
			</div>
		</PopoverCard>
	);
}

export function ActiveSubagentsPill({ runs }: { runs: readonly SubagentRunUi[] }) {
	const t = useT();
	const id = useId();
	const popoverId = `active-subagents-${id}`;
	const anchorName = `--active-subagents-${id.replaceAll(/[^a-zA-Z0-9_-]/gu, "")}`;
	const [open, setOpen] = useState(false);
	const [inspectTarget, setInspectTarget] = useState<{ botId: string; runId?: string } | null>(null);
	const [now, setNow] = useState(Date.now());
	const active = useMemo(
		() => mergeSubagentRunsByRunId(runs).filter((run) => run.status === "running"),
		[runs],
	);
	const groups = useMemo(() => groupChainNodesByBot(extractChainNodesFromRuns(runs)), [runs]);
	useEffect(() => {
		if (active.length === 0) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [active.length]);
	if (!active.length) return null;
	const first = active[0];
	const summary = first ? runSummary(first) : "";
	const stalled = active.some((run) => {
		const last = asTimestamp(run.lastActivityAt ?? run.startedAt);
		return last != null && now - last >= STALE_AFTER_MS;
	});
	const locate = (runId: string) => {
		locateRun(runId);
		setOpen(false);
	};
	const inspect = (botId: string, runId: string) => {
		setInspectTarget({ botId, runId });
		setOpen(false);
	};
	return (
		<div className="v2-active-subagents-slot">
			<ActivePillTrigger
				count={active.length}
				summary={summary}
				stalled={stalled}
				open={open}
				anchorName={anchorName}
				popoverId={popoverId}
				t={t}
				onToggle={() => {
					setNow(Date.now());
					setOpen((value) => !value);
				}}
			/>
			<ActiveSubagentsPopover
				id={popoverId}
				anchorName={anchorName}
				open={open}
				active={active}
				now={now}
				t={t}
				onOpenChange={setOpen}
				onLocate={locate}
				onInspect={inspect}
			/>
			{inspectTarget && groups.length > 0 && (
				<BotChainInspectorModal
					groups={groups}
					initialBotId={inspectTarget.botId}
					initialRunId={inspectTarget.runId}
					onClose={() => setInspectTarget(null)}
				/>
			)}
		</div>
	);
}
