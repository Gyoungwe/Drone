import { useEffect, useRef, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { InlineBanner, StatusChip, V2Button } from "../primitives";
import { openSettingsToJev } from "../settings/jev-focus-store";
import { useHostPromptStore } from "./host-prompt";
import "./convo-polish.css";
import type { ProcessStep, RunModel } from "./process-model";
import { RecallStepDetail } from "./RecallStepDetail";
import { StepKindChip } from "./StepKindChip";
import { SubagentRunsStrip } from "./SubagentRunPreview";
import { runHeadline, stepStatusText, stepTitle } from "./step-text";
import "./acp-thinking.css";

type T = ReturnType<typeof useT>;

/** 状态点：完成翠绿、等你定琥珀、停止 / 出错淡墨、运行中流光色 */
export function RunDot({ state }: { state: RunModel["state"] }) {
	return <span className={`v2-run-dot is-${state}`} aria-hidden="true" />;
}

function StepDetail({ step, t, onInspect }: { step: ProcessStep; t: T; onInspect?: () => void }) {
	const isJev = step.kind === "jev";
	const isThinking = step.kind === "thinking";
	const recallMeta =
		step.contextMeta?.type === "knowledgeRecall" &&
		(step.contextMeta.recallGate || step.contextMeta.recallRerank)
			? step.contextMeta
			: null;
	return (
		<div className="v2-step-detail" data-testid={isJev ? "v2-jev-step-detail" : undefined}>
			{recallMeta && <RecallStepDetail meta={recallMeta} t={t} />}
			{step.planEntries && step.planEntries.length > 0 && (
				<ul className="v2-step-plan" data-testid="v2-step-plan">
					{step.planEntries.map((entry) => (
						<li key={`${entry.status}:${entry.content}`} className={`v2-step-plan-item is-${entry.status}`}>
							<span className="v2-step-plan-dot" aria-hidden="true" />
							<span className="v2-step-plan-text">{entry.content}</span>
						</li>
					))}
				</ul>
			)}
			{step.detail &&
				(isThinking ? (
					<div className="v2-step-prose" data-testid="v2-step-prose">
						{step.detail}
					</div>
				) : (
					<pre className={`v2-code-block${isJev ? " is-prose" : ""}`}>{step.detail}</pre>
				))}
			{step.output && (
				<>
					<span className="v2-step-detail-label">{t("message.v2.step.output")}</span>
					<pre className="v2-code-block">{step.output}</pre>
				</>
			)}
			{(isJev || onInspect) && (
				<div className="v2-step-detail-actions">
					{isJev && (
						<V2Button
							variant="link"
							size="xs"
							onClick={() => openSettingsToJev()}
							data-testid="v2-jev-step-settings-btn"
						>
							{t("message.v2.jevRoute.adjustSettings")}
						</V2Button>
					)}
					{onInspect && (
						<V2Button variant="link" size="xs" onClick={onInspect}>
							{t("message.v2.step.inspect")}
						</V2Button>
					)}
				</div>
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
	lang,
}: {
	step: ProcessStep;
	run: RunModel;
	last: boolean;
	expanded: boolean;
	onToggle: () => void;
	onInspect?: () => void;
	t: T;
	lang: string;
}) {
	const waiting = run.state === "waiting" && step.status === "active";
	const node = waiting ? "is-waiting" : `is-${step.status}`;
	const chipLabel =
		step.contextMeta?.type === "jev" && step.contextMeta.route.engine === "laya-local"
			? t("message.v2.kind.laya")
			: undefined;
	return (
		<div
			className={`v2-step${last ? " is-last" : ""}`}
			data-testid="v2-process-step"
			data-kind={step.kind}
			data-status={step.status}
		>
			<div className="v2-step-rail">
				<span className={`v2-step-node ${node}`} />
				{!last && <span className={`v2-step-line${step.status === "done" ? " is-done" : ""}`} />}
			</div>
			<div className="v2-step-body">
				<button type="button" className="v2-step-head" onClick={onToggle} aria-expanded={expanded}>
					<span className="v2-step-main">
						<StepKindChip kind={step.kind} label={chipLabel} />
						<span
							className={`v2-step-title is-${step.status}${step.kind === "thinking" ? " is-thinking" : ""}`}
						>
							{stepTitle(step, t, lang)}
						</span>
						{step.target && (
							<span className="v2-step-target">
								{step.tool.toLowerCase() === "antigravity_acp_permission" && lang.startsWith("en")
									? "Antigravity permission"
									: step.target}
							</span>
						)}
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
		<InlineBanner
			tone={isErr ? "err" : "warn"}
			testId="v2-decision-strip"
			title={
				<span className="v2-decision-head">
					<span>{title}</span>
					<StatusChip tone={isErr ? "err" : "warn"}>{t(`message.v2.state.${run.state}`)}</StatusChip>
				</span>
			}
			actions={
				onInspect && failing ? (
					<V2Button variant="secondary" size="xs" onClick={() => onInspect(failing.id)}>
						{t("message.v2.strip.inspectTrace")}
					</V2Button>
				) : undefined
			}
		>
			{desc}
		</InlineBanner>
	);
}

/**
 * 消息流里的过程块：一行摘要（无百分比数字）+ 仅运行中显示的 2px 流光细线 + 可展开的带徽标步骤列表；
 * 等待决定或出错时合并成一条提示条。运行结束自动收起步骤列表（用户手动切换后不再自动变）。
 */
export function ProcessBlock({
	run,
	onInspect,
	turnActive = false,
}: {
	run: RunModel;
	onInspect?: (stepId: string) => void;
	turnActive?: boolean;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const live = run.state === "running" || run.state === "waiting";
	const [collapsed, setCollapsed] = useState<boolean | null>(null);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const [visible, setVisible] = useState(false);
	const blockRef = useRef<HTMLElement>(null);
	const hostPrompt = useHostPromptStore((s) => s.open);
	const folded = collapsed ?? !live;
	const pct = Math.round(run.progress * 100);
	useEffect(() => {
		const block = blockRef.current;
		if (!block || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)));
		observer.observe(block);
		return () => observer.disconnect();
	}, []);
	const toggleStep = (id: string) =>
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	return (
		<section
			ref={blockRef}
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
					<span className="v2-process-caret" aria-hidden="true">
						{folded ? "▸" : "▾"}
					</span>
					<RunDot state={turnActive && run.state === "done" ? "stopped" : run.state} />
					<span className="v2-process-title">{runHeadline(run, t, language, turnActive)}</span>
				</span>
			</button>
			{run.state === "running" && (
				<div className="v2-progress-rail" data-testid="v2-horizon-stream" aria-hidden="true">
					<div className="v2-progress-fill is-running" style={{ width: `${pct}%` }}>
						<div className={`v2-progress-shimmer${visible ? " is-visible" : ""}`} />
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
							lang={language}
						/>
					))}
				</div>
			)}
			{run.subagentRuns && run.subagentRuns.length > 0 && (
				<SubagentRunsStrip runs={run.subagentRuns} outputs={run.subagentOutputs} chain={run.chain} />
			)}
		</section>
	);
}
