import { basenameOf, type DeliveredFile, localResourceHref } from "@drone/shared";
import { type ReactNode, useEffect, useMemo, useRef } from "react";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { ChainTrajectorySection } from "./ChainTrajectorySection";
import { ContextView } from "./ContextView";
import { extractChainNodesFromRuns } from "./chain-trajectory";
import { ProgressList } from "./PaneProgress";
import { Fold, FoldersTree } from "./PaneSections";
import { outputFolders } from "./pane-model";
import type { ProcessStep, RunModel, StepKind } from "./process-model";
import { usePaneContext } from "./use-pane-context";
import "./sync-panel.css";

/** 按种类自定义竖版详情（原型 customRenderers）：插件可为自己的步骤种类提供可视化 */
export type StepDetailRenderer = (step: ProcessStep, run: RunModel) => ReactNode;

export type SyncPanelView = "all" | "trace" | "context";

/** 跟随时滚到进行中的步骤（同一步只滚一次） */
function useFollowScroll(focusedId: string | null, autoSync: boolean) {
	const items = useRef<Record<string, HTMLLIElement | null>>({});
	const last = useRef<string | null>(null);
	useEffect(() => {
		if (!autoSync || !focusedId || last.current === focusedId) return;
		last.current = focusedId;
		items.current[focusedId]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [focusedId, autoSync]);
	return (id: string) => (el: HTMLLIElement | null) => {
		items.current[id] = el;
	};
}

export interface SyncPanelProps {
	run: RunModel | null;
	focusedStepId: string | null;
	autoSync: boolean;
	onToggleAutoSync: (next: boolean) => void;
	/** 对话里「在边栏展开」：定位并展开那一步 */
	onFocusStep: (stepId: string) => void;
	/** 点步骤行：展开着就收起，没展开就展开（open = 点之前是否展开，跟随中自动展开的也算） */
	onToggleStep: (stepId: string, open: boolean) => void;
	renderers?: Partial<Record<StepKind, StepDetailRenderer>>;
	/** 展示页签：trace = 执行轨迹（步骤/过滤事件/产物），context = 文件与上下文，all = 全部 */
	view?: SyncPanelView;
}

function TraceArtifacts({ files, cwd }: { files: readonly DeliveredFile[]; cwd: string | null }) {
	const t = useT();
	const openPreview = useUiStore((s) => s.openResourcePreview);
	if (!files.length) return <p className="v2-sync-empty">{t("message.v2.deliverables.empty")}</p>;
	return (
		<div>
			{files.map((file) => {
				const href = localResourceHref(file.path) ?? file.path;
				return (
					<button
						key={file.path}
						type="button"
						className="v2-trace-artifact"
						onClick={() => openPreview({ href, label: file.title, cwd: cwd ?? undefined })}
					>
						<div className="v2-art-info">
							<span className="v2-art-name">{file.title || basenameOf(file.path)}</span>
							<span className="v2-art-meta">{file.description ?? basenameOf(file.path)}</span>
						</div>
						<span className="v2-trace-artifact-ready">{t("message.v2.deliverables.ready")}</span>
					</button>
				);
			})}
		</div>
	);
}

function useSessionChainNodes(run: RunModel | null) {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const transcript = useTranscriptStore((s) => selectTranscript(s, activeSessionId));
	return useMemo(() => {
		const msgRuns = transcript.messages.flatMap((m) => (m.kind === "subagent" ? m.runs : []));
		const streamRuns = transcript.streaming?.subagentRuns ?? [];
		return extractChainNodesFromRuns([...msgRuns, ...streamRuns], run?.chain ?? []);
	}, [transcript.messages, transcript.streaming, run?.chain]);
}

function TraceFolds(props: {
	run: RunModel | null;
	focused: string | null;
	onToggleStep: (stepId: string, open: boolean) => void;
	renderers?: Partial<Record<StepKind, StepDetailRenderer>>;
	itemRef: (id: string) => (el: HTMLLIElement | null) => void;
	follow: ReactNode;
	view: SyncPanelView;
	turnArtifacts: readonly DeliveredFile[];
	ctx: ReturnType<typeof usePaneContext>;
	chainNodes: ReturnType<typeof useSessionChainNodes>;
}) {
	const t = useT();
	const { ctx, chainNodes, view, turnArtifacts } = props;
	return (
		<>
			<Fold title={t("message.v2.panel.progress")} tool={props.follow} testId="v2-pane-progress">
				<ProgressList
					todos={ctx.todos}
					run={props.run}
					focused={props.focused}
					onToggleStep={props.onToggleStep}
					renderers={props.renderers}
					itemRef={props.itemRef}
					empty={t("message.v2.panel.noSteps")}
				/>
			</Fold>
			{chainNodes.length > 0 && (
				<Fold
					title={t("message.v2.panel.chainTitle")}
					tool={<span className="v2-art-count">{chainNodes.length}</span>}
					testId="v2-pane-chain"
				>
					<ChainTrajectorySection nodes={chainNodes} />
				</Fold>
			)}
			{ctx.filteredEvents.length > 0 && (
				<Fold
					title={t("message.v2.panel.filteredEvents")}
					tool={
						<span className="v2-art-count">
							{t("message.v2.panel.filteredCount", { count: ctx.filteredEvents.length })}
						</span>
					}
					testId="v2-pane-filtered"
				>
					<ul className="v2-trace-list">
						{ctx.filteredEvents.map((ev, idx) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: filtered event list is append-only
							<li key={idx}>• {ev}</li>
						))}
					</ul>
				</Fold>
			)}
			{view === "trace" && (
				<Fold
					title={t("message.v2.deliverables.title")}
					tool={
						<span className="v2-art-count">
							{t("message.v2.deliverables.count", { count: turnArtifacts.length })}
						</span>
					}
					testId="v2-pane-artifacts"
				>
					<TraceArtifacts files={turnArtifacts} cwd={ctx.cwd} />
				</Fold>
			)}
		</>
	);
}

/**
 * 右侧「边栏」：按页签分「执行轨迹」（步骤、已静默过滤的系统事件、本轮交付产物）
 * 与「文件与上下文」（工作目录、上下文占用与分项）。
 */
export function SyncPanel({
	run,
	focusedStepId,
	autoSync,
	onToggleAutoSync,
	onToggleStep,
	renderers,
	view = "all",
}: SyncPanelProps) {
	const t = useT();
	const ctx = usePaneContext();
	const steps = run?.steps ?? [];
	const chainNodes = useSessionChainNodes(run);
	const running = run?.state === "running" || run?.state === "waiting";
	const live = steps.findLast((s) => s.status === "active")?.id ?? null;
	const focused = autoSync ? (live ?? focusedStepId) : focusedStepId;
	const itemRef = useFollowScroll(focused, autoSync);
	const folders = useMemo(() => outputFolders(ctx.deliveries, ctx.cwd), [ctx.deliveries, ctx.cwd]);
	const turnArtifacts = run?.artifacts.length ? run.artifacts : ctx.deliveries;
	const follow = running && !ctx.todos.length && (
		<button
			type="button"
			className={`v2-follow${autoSync ? " is-on" : ""}`}
			onClick={() => onToggleAutoSync(!autoSync)}
		>
			{autoSync ? t("message.v2.panel.follow") : t("message.v2.panel.resume")}
		</button>
	);
	const showTrace = view === "all" || view === "trace";
	const showContext = view === "all" || view === "context";
	return (
		<section
			className="v2-sync"
			data-testid="v2-sync-panel"
			data-view={view}
			aria-label={t("message.v2.panel.title")}
		>
			{showTrace && (
				<TraceFolds
					run={run}
					focused={focused}
					onToggleStep={onToggleStep}
					renderers={renderers}
					itemRef={itemRef}
					follow={follow}
					view={view}
					turnArtifacts={turnArtifacts}
					ctx={ctx}
					chainNodes={chainNodes}
				/>
			)}
			{showContext && (
				<>
					<Fold title={t("message.v2.panel.folders")} testId="v2-pane-folders">
						<FoldersTree cwd={ctx.cwd} folders={folders} />
					</Fold>
					<Fold title={t("message.v2.panel.context")} testId="v2-pane-context">
						<ContextView />
					</Fold>
				</>
			)}
		</section>
	);
}
