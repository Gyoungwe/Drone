import { useMemo, useState } from "react";
import { ChevronDownIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { HorizonStream } from "./HorizonStream";
import { useHostPromptStore } from "./host-prompt";
import type { ProcessStep, RunModel } from "./process-model";
import { StepKindChip } from "./StepKindChip";
import { runHeadline, stepStatusText, stepTitle, streamTicks } from "./step-text";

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

/**
 * 消息流里的过程块（负责人 ProcessBlock 原型）：状态点 + 标题 + 百分比 → 行内流光地平线 →
 * 1px 细线时间轴（种类芯片、进行态 / 完成态标题、等宽对象、耗时）。流光线只在运行 / 等你定时出现，跑完就收起。等你定时节点转琥珀并提示确认卡位置；
 * 运行结束自动收起时间轴（用户手动展开 / 收起后不再自动变）。
 */
export function ProcessBlock({ run, onInspect }: { run: RunModel; onInspect?: (stepId: string) => void }) {
	const t = useT();
	const live = run.state === "running" || run.state === "waiting";
	const [collapsed, setCollapsed] = useState<boolean | null>(null);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const ticks = useMemo(() => streamTicks(run), [run]);
	// 等的是系统授权对话框（插件任务授权）时，提示去对话框确认而不是看下方确认卡
	const hostPrompt = useHostPromptStore((s) => s.open);
	const folded = collapsed ?? !live;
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
			<div className="v2-process-head">
				<span className="v2-process-headline">
					<RunDot state={run.state} />
					<span className="v2-process-title">{runHeadline(run, t)}</span>
				</span>
				<span className="v2-process-tools">
					<span className={`v2-process-pct${run.state === "done" ? " is-done" : ""}`}>
						{Math.round(run.progress * 100)}%
					</span>
					<button
						type="button"
						className="v2-icon-btn"
						onClick={() => setCollapsed(!folded)}
						title={folded ? t("message.v2.expand") : t("message.v2.collapse")}
						aria-label={folded ? t("message.v2.expand") : t("message.v2.collapse")}
					>
						<ChevronDownIcon size={14} className={folded ? "-rotate-90" : ""} />
					</button>
				</span>
			</div>
			{live && <HorizonStream progress={run.progress} state={run.state} ticks={ticks} />}
			{run.state === "waiting" && (
				<p className="v2-process-wait">
					{hostPrompt ? t("message.v2.step.waitNative") : t("message.v2.step.waitHint")}
				</p>
			)}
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
		</section>
	);
}
