import { type ReactNode, useEffect, useRef } from "react";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import type { ProcessArtifact, ProcessStep, RunModel, StepKind } from "./process-model";
import { stepStatusText, stepTitle } from "./step-text";
import "./sync-panel.css";

type T = ReturnType<typeof useT>;

/** 按种类自定义竖版详情（原型 customRenderers）：插件可为自己的步骤种类提供可视化 */
export type StepDetailRenderer = (step: ProcessStep, run: RunModel) => ReactNode;

/** 展开后的明细：对象（路径 / 命令）、过程正文、输出。行上只留标题与耗时。 */
function DefaultDetail({ step, t }: { step: ProcessStep; t: T }) {
	return (
		<>
			{step.target && <span className="v2-sync-target">{step.target}</span>}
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
	open: boolean;
	onToggle: () => void;
	render?: StepDetailRenderer;
	itemRef: (el: HTMLDivElement | null) => void;
	t: T;
}) {
	const { step, run, open, t } = props;
	const waiting = run.state === "waiting" && step.status === "active";
	const tone = waiting ? "waiting" : step.status;
	return (
		<div ref={props.itemRef} className="v2-sync-step" data-testid="v2-sync-step" data-focused={open}>
			<button type="button" className="v2-sync-row" aria-expanded={open} onClick={props.onToggle}>
				<span className={`v2-step-node is-${tone}`} />
				<span className={`v2-sync-row-title is-${step.status}${open ? " is-open" : ""}`}>
					{stepTitle(step, t)}
				</span>
				<span className={`v2-sync-row-meta${waiting ? " is-waiting" : ""}`}>
					{stepStatusText(step, run.state, t)}
				</span>
			</button>
			{open && (
				<div className={`v2-sync-detail is-${tone}`}>
					{props.render ? props.render(step, run) : <DefaultDetail step={step} t={t} />}
				</div>
			)}
		</div>
	);
}

/** 一件产物：整行点开 = 右侧栏「预览」（PDF / Markdown / 图片 / 代码按类型呈现）；右侧「来源」定位到产出它的那一步。 */
function ArtifactRow({ artifact, onLocate, t }: { artifact: ProcessArtifact; onLocate: () => void; t: T }) {
	const cwd = useSessionsStore((s) => s.cwd);
	const open = () =>
		useUiStore
			.getState()
			.openResourcePreview({ href: artifact.path, cwd: cwd ?? undefined, label: artifact.title });
	return (
		<div className="v2-artifact" data-testid="v2-artifact">
			<button type="button" className="v2-artifact-main" onClick={open} title={artifact.path}>
				<span className="v2-artifact-name">{artifact.title}</span>
				<span className="v2-artifact-path">{artifact.description ?? artifact.path}</span>
			</button>
			<button
				type="button"
				className="v2-link-btn"
				onClick={onLocate}
				title={t("message.v2.panel.locateHint")}
			>
				{t("message.v2.panel.locate")}
			</button>
		</div>
	);
}

/** 跟随时滚到进行中的步骤（同一步只滚一次） */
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

function Section({ label, count, tool }: { label: string; count: ReactNode; tool?: ReactNode }) {
	return (
		<div className="v2-sync-section">
			<span>{label}</span>
			<span className="v2-sync-count">{count}</span>
			{tool}
		</div>
	);
}

export interface SyncPanelProps {
	run: RunModel | null;
	focusedStepId: string | null;
	autoSync: boolean;
	onToggleAutoSync: (next: boolean) => void;
	/** 产物「来源」：定位并展开产出它的那一步 */
	onFocusStep: (stepId: string) => void;
	/** 点步骤行：没展开的展开，展开着的收起（open = 点之前是否展开，跟随中自动展开的也算） */
	onToggleStep: (stepId: string, open: boolean) => void;
	renderers?: Partial<Record<StepKind, StepDetailRenderer>>;
}

/**
 * 右侧「边栏」：只放对话里看不全的东西——本轮产物（有才出现）与执行轨迹（一行一步：节点、标题、耗时；
 * 对象与输出点开才看）。状态与进度已在会话顶栏与过程块里，这里不再重复；「跟随」只在运行时出现。
 */
export function SyncPanel({
	run,
	focusedStepId,
	autoSync,
	onToggleAutoSync,
	onFocusStep,
	onToggleStep,
	renderers,
}: SyncPanelProps) {
	const t = useT();
	const steps = run?.steps ?? [];
	const artifacts = run?.artifacts ?? [];
	const running = run?.state === "running" || run?.state === "waiting";
	const live = steps.findLast((s) => s.status === "active")?.id ?? null;
	const focused = autoSync ? (live ?? focusedStepId) : focusedStepId;
	const items = useFollowScroll(focused, autoSync);
	const follow = running && (
		<button
			type="button"
			className={`v2-follow${autoSync ? " is-on" : ""}`}
			onClick={() => onToggleAutoSync(!autoSync)}
		>
			{autoSync ? t("message.v2.panel.follow") : t("message.v2.panel.resume")}
		</button>
	);
	return (
		<section className="v2-sync" data-testid="v2-sync-panel" aria-label={t("message.v2.panel.title")}>
			{artifacts.length > 0 && (
				<div className="v2-sync-group">
					<Section label={t("message.v2.panel.sectionArtifacts")} count={artifacts.length} />
					{artifacts.map((artifact) => (
						<ArtifactRow
							key={artifact.path}
							artifact={artifact}
							onLocate={() => onFocusStep(artifact.stepId)}
							t={t}
						/>
					))}
				</div>
			)}
			<div className="v2-sync-group">
				<Section
					label={t("message.v2.panel.sectionSteps")}
					count={steps.length ? `${run?.doneCount ?? 0}/${steps.length}` : ""}
					tool={follow}
				/>
				{steps.length === 0 && <p className="v2-sync-empty">{t("message.v2.panel.noSteps")}</p>}
				{run &&
					steps.map((step) => (
						<PanelStep
							key={step.id}
							step={step}
							run={run}
							open={focused === step.id}
							onToggle={() => onToggleStep(step.id, focused === step.id)}
							render={renderers?.[step.kind]}
							itemRef={(el) => {
								items.current[step.id] = el;
							}}
							t={t}
						/>
					))}
			</div>
		</section>
	);
}
