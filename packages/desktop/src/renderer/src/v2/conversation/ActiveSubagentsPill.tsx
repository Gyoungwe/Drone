import type { SubagentRunUi } from "@drone/shared";
import { type CSSProperties, useEffect, useId, useMemo, useState } from "react";
import { SubagentAvatar } from "../../components/chat/SubagentAvatar";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import {
	mergeRunsWithLifecycle,
	selectParentLifecycleRuns,
	useSubagentSessionsStore,
} from "../../stores/subagent-sessions";
import { ActionChip, PopoverCard, V2Button } from "../primitives";
import { BotChainInspectorModal } from "./BotChainInspectorModal";
import {
	extractChainNodesFromRuns,
	groupChainNodesByBot,
	mergeSubagentRunsByRunId,
} from "./chain-trajectory";
import {
	isSubagentActive,
	resolveChildSessionId,
	resolveSubagentLifecycleState,
} from "./subagent-lifecycle-view";
import "./subagent-session-view.css";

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

function runSummary(run: SubagentRunUi, t: Translate): string {
	if (resolveSubagentLifecycleState(run) === "blocked") {
		return run.needsInputReason || t("subagentActivity.needsInputAction");
	}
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
	blockedCount,
	summary,
	stalled,
	open,
	anchorName,
	popoverId,
	t,
	onToggle,
}: {
	count: number;
	blockedCount: number;
	summary: string;
	stalled: boolean;
	open: boolean;
	anchorName: string;
	popoverId: string;
	t: Translate;
	onToggle: () => void;
}) {
	const alert = stalled || blockedCount > 0;
	return (
		<ActionChip
			className={`v2-active-subagents-pill${alert ? " is-stalled" : ""}${blockedCount > 0 ? " is-blocked" : ""}`}
			style={{ anchorName } as CSSProperties}
			popoverTarget={popoverId}
			data-testid="active-subagents-trigger"
			aria-expanded={open}
			aria-label={t("subagentActivity.activeLabel", {
				count,
				task:
					blockedCount > 0
						? t("subagentActivity.needsInputAction")
						: stalled
							? t("subagentActivity.stalledTask")
							: summary.slice(0, 100),
			})}
			onClick={onToggle}
			label={
				<span className="v2-active-subagents-label">
					<span className={`v2-active-subagents-dot${alert ? " is-stalled" : ""}`} aria-hidden="true" />
					<span>{t("subagentActivity.activeCount", { count })}</span>
					{blockedCount > 0 && (
						<span className="v2-active-subagents-warning">· {t("subagentActivity.blocked")}</span>
					)}
					{summary && <span className="v2-active-subagents-summary">· {summary}</span>}
					{stalled && blockedCount === 0 && (
						<span className="v2-active-subagents-warning">· {t("subagentActivity.stalledTask")}</span>
					)}
				</span>
			}
			trailing={<span aria-hidden="true">⌃</span>}
		/>
	);
}

function SubagentItemTrailing({
	run,
	botId,
	runId,
	hasChildSession,
	t,
	onInspect,
	onOpenSession,
}: {
	run: SubagentRunUi;
	botId: string;
	runId: string;
	hasChildSession: boolean;
	t: Translate;
	onInspect: (botId: string, runId: string) => void;
	onOpenSession?: (run: SubagentRunUi) => void;
}) {
	if (hasChildSession) {
		return (
			<V2Button
				variant="primary"
				size="xs"
				data-testid="active-subagent-enter"
				onClick={() => onOpenSession?.(run)}
			>
				{t("subagentActivity.enterChildSession")}
			</V2Button>
		);
	}
	return (
		<V2Button variant="link" size="xs" onClick={() => onInspect(botId, runId)}>
			{t("subagentActivity.openFullInspector")}
		</V2Button>
	);
}

function ActiveSubagentItem({
	run,
	now,
	t,
	onLocate,
	onInspect,
	onOpenSession,
}: {
	run: SubagentRunUi;
	now: number;
	t: Translate;
	onLocate: (runId: string) => void;
	onInspect: (botId: string, runId: string) => void;
	onOpenSession?: (run: SubagentRunUi) => void;
}) {
	const runId = run.runId ?? run.key;
	const botId = run.to ?? run.agent;
	const blocked = resolveSubagentLifecycleState(run) === "blocked";
	const last = asTimestamp(run.lastActivityAt ?? run.startedAt);
	const started = asTimestamp(run.startedAt);
	const stalled = !blocked && last != null && now - last >= STALE_AFTER_MS;
	const steps = run.stepCount
		? t("subagentActivity.steps", { count: run.stepCount })
		: t("subagentActivity.dispatched");
	const hasChildSession = Boolean(onOpenSession && resolveChildSessionId(run));
	const badge = blocked ? t("subagentActivity.blocked") : stalled ? t("subagentActivity.stalledShort") : null;
	return (
		<div className={`v2-active-subagents-item${stalled || blocked ? " is-stalled" : ""}`} key={runId}>
			<button
				type="button"
				className="v2-active-subagents-locate"
				onClick={() => (hasChildSession ? onOpenSession?.(run) : onLocate(runId))}
			>
				<SubagentAvatar name={botId} state="running" />
				<span className="v2-active-subagents-item-main">
					<strong>
						{run.from ?? "main"} → {botId}
					</strong>
					<span>
						{blocked
							? run.needsInputReason || t("subagentActivity.needsInputAction")
							: run.currentAction || t("subagentActivity.dispatched")}
					</span>
					<span className="v2-active-subagents-meta">
						{steps}
						{started != null && ` · ${elapsedLabel(now - started)}`}
						{last != null && ` · ${relativeLabel(now - last, t)}`}
					</span>
				</span>
				{badge && <span className="v2-active-subagents-stalled-label">{badge}</span>}
			</button>
			<SubagentItemTrailing
				run={run}
				botId={botId}
				runId={runId}
				hasChildSession={hasChildSession}
				t={t}
				onInspect={onInspect}
				onOpenSession={onOpenSession}
			/>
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
	onOpenSession,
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
	onOpenSession?: (run: SubagentRunUi) => void;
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
						onOpenSession={onOpenSession}
					/>
				))}
			</div>
		</PopoverCard>
	);
}

function openActiveChildSession(run: SubagentRunUi, parentSessionId: string | null): void {
	const childSessionId = resolveChildSessionId(run);
	const resolvedParentId = run.parentSessionId ?? parentSessionId;
	if (!childSessionId || !resolvedParentId) return;
	void useSubagentSessionsStore.getState().openChildView({
		parentSessionId: resolvedParentId,
		childSessionId,
		runId: run.runId,
		botName: run.botName ?? run.to ?? run.agent,
		run,
	});
}

function hasStalledActiveRun(active: readonly SubagentRunUi[], now: number): boolean {
	return active.some((run) => {
		if (resolveSubagentLifecycleState(run) === "blocked") return false;
		const last = asTimestamp(run.lastActivityAt ?? run.startedAt);
		return last != null && now - last >= STALE_AFTER_MS;
	});
}

function useActiveSubagentsModel(runs: readonly SubagentRunUi[]) {
	const [now, setNow] = useState(Date.now());
	const parentSessionId = useSessionsStore((s) => s.activeSessionId);
	const lifecycleRuns = useSubagentSessionsStore((s) => selectParentLifecycleRuns(s, parentSessionId));
	const mergedRuns = useMemo(
		() => mergeRunsWithLifecycle(mergeSubagentRunsByRunId(runs), lifecycleRuns, { includeUnmatched: true }),
		[runs, lifecycleRuns],
	);
	const active = useMemo(() => mergedRuns.filter((run) => isSubagentActive(run)), [mergedRuns]);
	const groups = useMemo(() => groupChainNodesByBot(extractChainNodesFromRuns(mergedRuns)), [mergedRuns]);
	useEffect(() => {
		if (active.length === 0) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [active.length]);
	return { parentSessionId, active, groups, now, refreshNow: () => setNow(Date.now()) };
}

export function ActiveSubagentsPill({ runs }: { runs: readonly SubagentRunUi[] }) {
	const t = useT();
	const id = useId();
	const popoverId = `active-subagents-${id}`;
	const anchorName = `--active-subagents-${id.replaceAll(/[^a-zA-Z0-9_-]/gu, "")}`;
	const [open, setOpen] = useState(false);
	const [inspectTarget, setInspectTarget] = useState<{ botId: string; runId?: string } | null>(null);
	const { parentSessionId, active, groups, now, refreshNow } = useActiveSubagentsModel(runs);
	if (!active.length) return null;
	const blockedCount = active.filter((run) => resolveSubagentLifecycleState(run) === "blocked").length;
	const first = active.find((run) => resolveSubagentLifecycleState(run) === "blocked") ?? active[0];
	const summary = first ? runSummary(first, t) : "";
	const stalled = hasStalledActiveRun(active, now);
	return (
		<div className="v2-active-subagents-slot">
			<ActivePillTrigger
				count={active.length}
				blockedCount={blockedCount}
				summary={summary}
				stalled={stalled}
				open={open}
				anchorName={anchorName}
				popoverId={popoverId}
				t={t}
				onToggle={() => {
					refreshNow();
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
				onLocate={(runId) => {
					locateRun(runId);
					setOpen(false);
				}}
				onInspect={(botId, runId) => {
					setInspectTarget({ botId, runId });
					setOpen(false);
				}}
				onOpenSession={(run) => {
					setOpen(false);
					openActiveChildSession(run, parentSessionId);
				}}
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
