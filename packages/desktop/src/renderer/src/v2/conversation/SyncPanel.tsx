import { type ReactNode, useEffect, useRef } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { RunDot } from "./ProcessBlock";
import type { ProcessArtifact, ProcessStep, RunModel, StepKind } from "./process-model";
import { StepKindChip } from "./StepKindChip";
import { stepStatusText, stepTitle } from "./step-text";

type T = ReturnType<typeof useT>;

/** 按种类自定义竖版详情（原型 customRenderers）：插件可为自己的步骤种类提供可视化 */
export type StepDetailRenderer = (step: ProcessStep, run: RunModel) => ReactNode;

function DefaultDetail({ step, t }: { step: ProcessStep; t: T }) {
	return (
		<>
			{step.detail && (
				<pre className={`v2-code-block${step.kind === "thinking" ? " is-prose" : ""}`}>{step.detail}</pre>
			)}
			{step.output && (
				<>
					<span className="v2-step-detail-label">{t("message.v2.step.output")}</span>
					<pre className="v2-code-block">{step.output}</pre>
				</>
			)}
		</>
	);
}

function PanelStep(props: {
	step: ProcessStep;
	run: RunModel;
	focused: boolean;
	onFocus: () => void;
	render?: StepDetailRenderer;
	itemRef: (el: HTMLDivElement | null) => void;
	t: T;
}) {
	const { step, run, focused, t } = props;
	const waiting = run.state === "waiting" && step.status === "active";
	return (
		<div ref={props.itemRef} className="v2-sync-step" data-testid="v2-sync-step" data-focused={focused}>
			<button type="button" className="v2-sync-step-head" onClick={props.onFocus}>
				<span className={`v2-step-node ${waiting ? "is-waiting" : `is-${step.status}`}`} />
				<span className="v2-sync-step-text">
					<span className="v2-step-main">
						<StepKindChip kind={step.kind} />
						<span className={`v2-step-title is-${step.status}${focused ? " is-focused" : ""}`}>
							{stepTitle(step, t)}
						</span>
					</span>
					{step.target && <span className="v2-step-target">{step.target}</span>}
				</span>
				<span className={`v2-step-status${waiting ? " is-waiting" : ""}`}>
					{stepStatusText(step, run.state, t)}
				</span>
			</button>
			{focused && (
				<div className={`v2-sync-detail is-${waiting ? "waiting" : step.status}`}>
					{props.render ? props.render(step, run) : <DefaultDetail step={step} t={t} />}
				</div>
			)}
		</div>
	);
}

function ArtifactRow({ artifact, onLocate, t }: { artifact: ProcessArtifact; onLocate: () => void; t: T }) {
	const cwd = useSessionsStore((s) => s.cwd);
	const open = () =>
		void getPi()
			.openResourceExternal(artifact.path, cwd ?? undefined)
			.catch((error: unknown) =>
				pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error)),
			);
	return (
		<div className="v2-artifact" data-testid="v2-artifact">
			<span className="v2-artifact-name">{artifact.title}</span>
			{artifact.description && <span className="v2-artifact-meta">{artifact.description}</span>}
			<span className="v2-artifact-path">{artifact.path}</span>
			<span className="v2-artifact-actions">
				<button type="button" className="v2-link-btn" onClick={onLocate}>
					{t("message.v2.panel.locate")}
				</button>
				<button type="button" className="v2-link-btn is-strong" onClick={open}>
					{t("message.v2.panel.open")}
				</button>
			</span>
		</div>
	);
}

/** 跟随同步时滚到进行中的步骤（同一步只滚一次） */
function useFollowScroll(focusedId: string | null, autoSync: boolean) {
	const items = useRef<Record<string, HTMLDivElement | null>>({});
	const last = useRef<string | null>(null);
	useEffect(() => {
		if (!autoSync || !focusedId || last.current === focusedId) return;
		last.current = focusedId;
		items.current[focusedId]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [focusedId, autoSync]);
	return items;
}

export interface SyncPanelProps {
	run: RunModel | null;
	focusedStepId: string | null;
	autoSync: boolean;
	onToggleAutoSync: (next: boolean) => void;
	onFocusStep: (stepId: string) => void;
	/** 不传 = 不显示关闭（由外层右侧栏统一提供） */
	onClose?: () => void;
	renderers?: Partial<Record<StepKind, StepDetailRenderer>>;
}

/**
 * 右侧「边栏」（负责人 VerticalSyncContextPanel 原型）：标题 + 跟随同步 → 2px 流光进度 →
 * 步骤 / 产物 / 百分比摘要 → 竖版步骤手风琴（跟随同步时自动展开进行中的一步）→ 本轮产物清单。
 */
export function SyncPanel({
	run,
	focusedStepId,
	autoSync,
	onToggleAutoSync,
	onFocusStep,
	onClose,
	renderers,
}: SyncPanelProps) {
	const t = useT();
	const state = run?.state ?? "done";
	const steps = run?.steps ?? [];
	const live = steps.findLast((s) => s.status === "active")?.id ?? null;
	const focused = autoSync ? (live ?? focusedStepId) : focusedStepId;
	const items = useFollowScroll(focused, autoSync);
	const pct = Math.round((run?.progress ?? 0) * 100);
	return (
		<section
			className={`v2-sync is-${state}`}
			data-testid="v2-sync-panel"
			aria-label={t("message.v2.panel.title")}
		>
			<header className="v2-sync-head">
				<span className="v2-sync-title">
					<RunDot state={state} />
					{t(`message.v2.state.${state}`)}
				</span>
				<span className="v2-sync-tools">
					<button
						type="button"
						className={`v2-follow${autoSync ? " is-on" : ""}`}
						onClick={() => onToggleAutoSync(!autoSync)}
					>
						<RunDot state={state} />
						{autoSync ? t("message.v2.panel.follow") : t("message.v2.panel.resume")}
					</button>
					{onClose && (
						<button
							type="button"
							className="v2-icon-btn"
							onClick={onClose}
							aria-label={t("message.v2.panel.close")}
						>
							×
						</button>
					)}
				</span>
			</header>
			<div className="v2-sync-rail" aria-hidden="true">
				<div className="v2-sync-rail-fill" style={{ width: `${pct}%` }} />
			</div>
			<div className="v2-sync-meta">
				<span>
					{t("message.v2.panel.steps", { done: run?.doneCount ?? 0, total: steps.length })} ·{" "}
					{t("message.v2.panel.artifacts", { count: run?.artifacts.length ?? 0 })}
				</span>
				<span className="v2-sync-pct">{pct}%</span>
			</div>
			<div className="v2-sync-body">
				<div className="v2-sync-section">{t("message.v2.panel.trail")}</div>
				{steps.length === 0 && <p className="v2-sync-empty">{t("message.v2.panel.noSteps")}</p>}
				{run &&
					steps.map((step) => (
						<PanelStep
							key={step.id}
							step={step}
							run={run}
							focused={focused === step.id}
							onFocus={() => onFocusStep(step.id)}
							render={renderers?.[step.kind]}
							itemRef={(el) => {
								items.current[step.id] = el;
							}}
							t={t}
						/>
					))}
				<div className="v2-sync-section is-artifacts">{t("message.v2.panel.delivered")}</div>
				{(run?.artifacts.length ?? 0) === 0 && (
					<p className="v2-sync-empty">{t("message.v2.panel.noArtifacts")}</p>
				)}
				{run?.artifacts.map((artifact) => (
					<ArtifactRow
						key={artifact.path}
						artifact={artifact}
						onLocate={() => onFocusStep(artifact.stepId)}
						t={t}
					/>
				))}
			</div>
		</section>
	);
}
