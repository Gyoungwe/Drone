import type { DeliveredFile } from "@drone/shared";
import { useMemo } from "react";
import { getPi } from "../../api";
import { RefreshIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { CountBadge, V2Button } from "../primitives";
import { ChainTrajectorySection } from "./ChainTrajectorySection";
import { ClaimEvidenceInspector, useProvenanceChains } from "./ClaimEvidenceInspector";
import { ContextView } from "./ContextView";
import { extractChainNodesFromRuns, mergeSubagentRunsByRunId } from "./chain-trajectory";
import { TodoChecklist } from "./PaneProgress";
import { Fold } from "./PaneSections";
import type { RunModel } from "./process-model";
import { usePaneContext } from "./use-pane-context";
import { useWorkspaceTree } from "./use-workspace-tree";
import { WorkspaceFileTree } from "./WorkspaceFileTree";
import "./sync-panel.css";

export interface SyncPanelProps {
	run?: RunModel | null;
}

function mergeDeliveredFiles(
	deliveries: readonly DeliveredFile[],
	artifacts: readonly DeliveredFile[],
): DeliveredFile[] {
	const byPath = new Map<string, DeliveredFile>();
	for (const file of deliveries) byPath.set(file.path, file);
	for (const file of artifacts) {
		if (!byPath.has(file.path)) byPath.set(file.path, file);
	}
	return [...byPath.values()];
}

function useSessionChainNodes(run: RunModel | null) {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const transcript = useTranscriptStore((s) => selectTranscript(s, activeSessionId));
	return useMemo(() => {
		const msgRuns = transcript.messages.flatMap((m) => (m.kind === "subagent" ? m.runs : []));
		const streamRuns = transcript.streaming?.subagentRuns ?? [];
		return extractChainNodesFromRuns(mergeSubagentRunsByRunId([...msgRuns, ...streamRuns]), run?.chain ?? []);
	}, [transcript.messages, transcript.streaming, run?.chain]);
}

function TaskSection({
	ctx,
	chainNodes,
}: {
	ctx: ReturnType<typeof usePaneContext>;
	chainNodes: ReturnType<typeof useSessionChainNodes>;
}) {
	const t = useT();
	const total = ctx.todos.length;
	const done = ctx.todos.filter((item) => item.status === "completed").length;
	const inProgress = ctx.todos.some((item) => item.status === "in_progress");
	const barState = total === 0 ? "idle" : done === total ? "done" : inProgress ? "running" : "pending";
	return (
		<section className={`v2-task-card is-${barState}`} data-testid="v2-task-summary">
			<div className="v2-task-head">
				<span className="v2-task-title">{t("message.v2.panel.taskCardTitle")}</span>
				{total > 0 && (
					<span className="v2-task-meta-inline tabular-nums">
						{t("message.v2.panel.taskChecklistCount", { done, total })}
					</span>
				)}
			</div>
			{total > 0 ? (
				<div className="v2-task-checklist">
					<TodoChecklist todos={ctx.todos} />
				</div>
			) : (
				<p className="v2-sync-empty" data-testid="v2-task-empty">
					{t("message.v2.panel.noTodos")}
				</p>
			)}
			{chainNodes.length > 0 && (
				<div className="v2-task-chain" data-testid="v2-pane-chain">
					<div className="v2-task-subhead">
						<span>{t("message.v2.panel.chainTitle")}</span>
						<CountBadge count={chainNodes.length} />
					</div>
					<ChainTrajectorySection nodes={chainNodes} />
				</div>
			)}
		</section>
	);
}

function FolderFoldTools({
	deliveredCount,
	onRevealFirst,
	supported,
	loading,
	onRefresh,
}: {
	deliveredCount: number;
	onRevealFirst: () => void;
	supported: boolean;
	loading: boolean;
	onRefresh: () => void;
}) {
	const t = useT();
	if (deliveredCount === 0 && !supported) return undefined;
	return (
		<span className="v2-fold-tools">
			{deliveredCount > 0 && (
				<>
					<CountBadge
						count={t("message.v2.deliverables.count", { count: deliveredCount })}
						testId="v2-pane-folders-count"
					/>
					<V2Button
						variant="ghost"
						size="xs"
						onClick={(e) => {
							e.preventDefault();
							e.stopPropagation();
							onRevealFirst();
						}}
						title={t("message.v2.deliverables.openAll")}
					>
						{t("message.v2.deliverables.openAll")}
					</V2Button>
				</>
			)}
			{supported && (
				<V2Button
					variant="ghost"
					size="xs"
					iconOnly
					className={`v2-wft-refresh-btn${loading ? " is-spinning" : ""}`}
					onClick={(e) => {
						e.preventDefault();
						e.stopPropagation();
						onRefresh();
					}}
					aria-label={t("message.v2.panel.refreshFiles")}
					title={t("message.v2.panel.refreshFiles")}
					data-testid="v2-pane-folders-refresh"
				>
					<RefreshIcon size={12} />
				</V2Button>
			)}
		</span>
	);
}

/**
 * 会话右侧统一单栏（无栏目页签）：
 * ① Task 任务清单（+ 聚合子代理联动行）
 * ② 工作目录（真实磁盘文件树 + 本会话交付文件标注）
 * ③ 证据溯源与上下文（Token 用量与记忆/文件分项）
 */
export function SyncPanel({ run = null }: SyncPanelProps) {
	const t = useT();
	const ctx = usePaneContext();
	const chainNodes = useSessionChainNodes(run);
	const provenanceChains = useProvenanceChains();
	const mergedFiles = useMemo(
		() => mergeDeliveredFiles(ctx.deliveries, run?.artifacts ?? []),
		[ctx.deliveries, run?.artifacts],
	);
	const refreshSignal = `${run?.state ?? "idle"}:${run?.doneCount ?? 0}:${ctx.isStreaming ? 1 : 0}:${ctx.messageCount}:${mergedFiles.length}`;
	const workspaceTree = useWorkspaceTree(ctx.cwd, refreshSignal);
	const revealFirst = () => {
		const first = mergedFiles[0];
		if (!first) return;
		const pi = getPi();
		if (typeof pi.fileAction === "function") {
			void pi.fileAction("reveal", first.path, ctx.cwd ?? null, null);
		}
	};

	return (
		<section className="v2-sync" data-testid="v2-sync-panel" aria-label={t("message.v2.panel.title")}>
			<TaskSection ctx={ctx} chainNodes={chainNodes} />
			<Fold
				title={t("message.v2.panel.folders")}
				tool={
					<FolderFoldTools
						deliveredCount={mergedFiles.length}
						onRevealFirst={revealFirst}
						supported={workspaceTree.supported}
						loading={workspaceTree.rootLoading}
						onRefresh={workspaceTree.refresh}
					/>
				}
				testId="v2-pane-folders"
			>
				<WorkspaceFileTree cwd={ctx.cwd} deliveredFiles={mergedFiles} tree={workspaceTree} />
			</Fold>
			<Fold
				title={t("message.v2.phase4.provenance.title")}
				tool={
					provenanceChains.length > 0 ? (
						<CountBadge count={t("message.v2.phase4.provenance.count", { count: provenanceChains.length })} />
					) : undefined
				}
				testId="v2-pane-provenance"
				defaultOpen={provenanceChains.length > 0}
			>
				<ClaimEvidenceInspector chains={provenanceChains} />
			</Fold>
			<Fold title={t("message.v2.panel.context")} testId="v2-pane-context">
				<ContextView />
			</Fold>
		</section>
	);
}
