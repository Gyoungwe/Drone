import type { SubagentRunUi } from "@drone/shared";
import { useState } from "react";
import { SubagentAvatar } from "../../components/chat/SubagentAvatar";
import { avatarStateForPanelStatus, avatarStateForRunUi } from "../../components/chat/subagent-avatar";
import { useT } from "../../i18n";
import { useHostPromptStore } from "./host-prompt";
import type { ProcessStep, RunModel } from "./process-model";
import { StepKindChip } from "./StepKindChip";
import { runHeadline, stepStatusText, stepTitle } from "./step-text";

type T = ReturnType<typeof useT>;

/** 状态点：完成翠绿、等你定琥珀、停止 / 出错淡墨、运行中流光色 */
export function RunDot({ state }: { state: RunModel["state"] }) {
	return <span className={`v2-run-dot is-${state}`} aria-hidden="true" />;
}

function StepDetail({ step, t, onInspect }: { step: ProcessStep; t: T; onInspect?: () => void }) {
	return (
		<div className="v2-step-detail">
			{step.detail && <pre className="v2-code-block">{step.detail}</pre>}
			{step.output && (
				<>
					<span className="v2-step-detail-label">{t("message.v2.step.output")}</span>
					<pre className="v2-code-block">{step.output}</pre>
				</>
			)}
			{onInspect && (
				<button type="button" className="v2-link-btn" onClick={onInspect}>
					{t("message.v2.step.inspect")}
				</button>
			)}
		</div>
	);
}

function StepRow({
	step,
	run,
	last,
	expanded,
	onToggle,
	onInspect,
	t,
}: {
	step: ProcessStep;
	run: RunModel;
	last: boolean;
	expanded: boolean;
	onToggle: () => void;
	onInspect?: () => void;
	t: T;
}) {
	const waiting = run.state === "waiting" && step.status === "active";
	const node = waiting ? "is-waiting" : `is-${step.status}`;
	return (
		<div
			className={`v2-step${last ? " is-last" : ""}`}
			data-testid="v2-process-step"
			data-status={step.status}
		>
			<div className="v2-step-rail">
				<span className={`v2-step-node ${node}`} />
				{!last && <span className={`v2-step-line${step.status === "done" ? " is-done" : ""}`} />}
			</div>
			<div className="v2-step-body">
				<button type="button" className="v2-step-head" onClick={onToggle} aria-expanded={expanded}>
					<span className="v2-step-main">
						<StepKindChip kind={step.kind} />
						<span
							className={`v2-step-title is-${step.status}${step.kind === "thinking" ? " is-thinking" : ""}`}
						>
							{stepTitle(step, t)}
						</span>
						{step.target && <span className="v2-step-target">{step.target}</span>}
					</span>
					<span className={`v2-step-status${waiting ? " is-waiting" : ""}`}>
						{stepStatusText(step, run.state, t)}
					</span>
				</button>
				{expanded && <StepDetail step={step} t={t} onInspect={onInspect} />}
			</div>
		</div>
	);
}

function DecisionStrip({
	run,
	hostPrompt,
	onInspect,
	t,
}: {
	run: RunModel;
	hostPrompt: boolean;
	onInspect?: (stepId: string) => void;
	t: T;
}) {
	if (run.state !== "waiting" && run.state !== "error") return null;
	const isErr = run.state === "error";
	const failing = isErr
		? run.steps.findLast((s) => s.status === "error")
		: run.steps.findLast((s) => s.status === "active");
	const failingSubagent = isErr ? run.subagentRuns?.findLast((r) => r.status === "error") : undefined;
	const title = isErr ? t("message.v2.strip.errorTitle") : t("message.v2.strip.waitingTitle");
	const desc = isErr
		? failing?.output ||
			failing?.target ||
			failingSubagent?.statusText ||
			failingSubagent?.task ||
			t("message.v2.state.error")
		: hostPrompt
			? t("message.v2.step.waitNative")
			: t("message.v2.step.waitHint");
	return (
		<div
			className={`v2-decision-strip${isErr ? " is-err" : ""}`}
			role={isErr ? "alert" : "status"}
			data-testid="v2-decision-strip"
		>
			<div className="v2-decision-head">
				<span>{title}</span>
				<span className="v2-decision-tag">{t(`message.v2.state.${run.state}`)}</span>
			</div>
			<p className="v2-decision-desc">{desc}</p>
			{onInspect && failing && (
				<button type="button" className="v2-link-btn is-strong" onClick={() => onInspect(failing.id)}>
					{t("message.v2.strip.inspectTrace")}
				</button>
			)}
		</div>
	);
}

function SubagentRunsStrip({ runs, t }: { runs: readonly SubagentRunUi[]; t: T }) {
	return (
		<div className="mt-2 space-y-2" data-testid="v2-process-subagents">
			{runs.map((item) => {
				const avatarState = item.panel
					? avatarStateForPanelStatus(item.panel.status)
					: avatarStateForRunUi(item.status, { expectsReply: item.supervisorRequest?.expectsReply === true });
				const statusLabel =
					item.status === "running"
						? t("message.subagent.running")
						: item.status === "error"
							? t("message.subagent.failed")
							: t("message.subagent.done");
				const label = item.from && item.to ? `${item.from} → ${item.to}` : item.agent;
				return (
					<div
						key={item.key}
						className="flex min-w-0 items-center gap-2 rounded-lg border border-border/60 bg-surface/40 px-3 py-2 text-xs"
						data-testid="subagent-run-row"
					>
						<SubagentAvatar
							name={item.to ?? item.agent}
							source={item.panel?.source}
							size="md"
							state={avatarState}
						/>
						<span className="truncate font-medium text-ink">{label}</span>
						{item.task && <span className="min-w-0 flex-1 truncate text-ink-dim">{item.task}</span>}
						<span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-ink-faint">
							{statusLabel}
						</span>
					</div>
				);
			})}
		</div>
	);
}

/**
 * 消息流里的过程块：一行摘要（无百分比数字）+ 仅运行中显示的 2px 流光细线 + 可展开的带徽标步骤列表；
 * 等待决定或出错时合并成一条提示条。运行结束自动收起步骤列表（用户手动切换后不再自动变）。
 */
export function ProcessBlock({ run, onInspect }: { run: RunModel; onInspect?: (stepId: string) => void }) {
	const t = useT();
	const live = run.state === "running" || run.state === "waiting";
	const [collapsed, setCollapsed] = useState<boolean | null>(null);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const hostPrompt = useHostPromptStore((s) => s.open);
	const folded = collapsed ?? !live;
	const pct = Math.round(run.progress * 100);
	const toggleStep = (id: string) =>
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	return (
		<section
			className={`v2-process is-${run.state}`}
			data-testid="v2-process-block"
			aria-label={t("message.v2.panel.trail")}
		>
			<button
				type="button"
				className="v2-process-head v2-process-toggle"
				aria-expanded={!folded}
				onClick={() => setCollapsed(!folded)}
			>
				<span className="v2-process-headline">
					<RunDot state={run.state} />
					<span className="v2-process-title">{runHeadline(run, t)}</span>
				</span>
				<span className="v2-process-caret" aria-hidden="true">
					{folded ? "▸" : "▾"}
				</span>
			</button>
			{run.state === "running" && (
				<div className="v2-progress-rail" data-testid="v2-horizon-stream" aria-hidden="true">
					<div className="v2-progress-fill is-running" style={{ width: `${pct}%` }}>
						<div className="v2-progress-shimmer" />
					</div>
				</div>
			)}
			<DecisionStrip run={run} hostPrompt={hostPrompt} onInspect={onInspect} t={t} />
			{!folded && (
				<div className="v2-steps">
					{run.steps.map((step, i) => (
						<StepRow
							key={step.id}
							step={step}
							run={run}
							last={i === run.steps.length - 1}
							expanded={expanded.has(step.id)}
							onToggle={() => toggleStep(step.id)}
							onInspect={onInspect ? () => onInspect(step.id) : undefined}
							t={t}
						/>
					))}
				</div>
			)}
			{run.subagentRuns && run.subagentRuns.length > 0 && <SubagentRunsStrip runs={run.subagentRuns} t={t} />}
		</section>
	);
}
