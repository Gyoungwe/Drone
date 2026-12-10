import type { DeliveredFile } from "@drone/shared";
import { useMemo } from "react";
import { RefreshIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { CountBadge, V2Button } from "../primitives";
import { ChainTrajectorySection } from "./ChainTrajectorySection";
import { ClaimEvidenceInspector, useProvenanceChains } from "./ClaimEvidenceInspector";
import { ContextView } from "./ContextView";
import { extractChainNodesFromRuns, mergeSubagentRunsByRunId } from "./chain-trajectory";
import { DeliverablesPanel } from "./DeliverablesPanel";
import { collectDeliverableItems, groupDeliverables } from "./deliverables-model";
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

function useSessionChainNodes(run: RunModel | null) {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const transcript = useTranscriptStore((s) => selectTranscript(s, activeSessionId));
	const streamingRuns = transcript.streaming?.subagentRuns;
	return useMemo(() => {
		const msgRuns = transcript.messages.flatMap((m) => (m.kind === "subagent" ? m.runs : []));
		const streamRuns = streamingRuns ?? [];
		return extractChainNodesFromRuns(mergeSubagentRunsByRunId([...msgRuns, ...streamRuns]), run?.chain ?? []);
	}, [transcript.messages, streamingRuns, run?.chain]);
}

function useDeliverableGroups(processArtifacts: readonly DeliveredFile[]) {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const transcript = useTranscriptStore((s) => selectTranscript(s, activeSessionId));
	const sessionItems = useMemo(
		() => collectDeliverableItems(transcript.messages, transcript.streaming?.subagentRuns),
		[transcript.messages, transcript.streaming?.subagentRuns],
	);
	const runItems = useMemo(() => collectDeliverableItems([], [], processArtifacts), [processArtifacts]);
	const items = useMemo(() => [...sessionItems, ...runItems], [sessionItems, runItems]);
	return useMemo(() => groupDeliverables(items), [items]);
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
	supported,
	loading,
	onRefresh,
}: {
	supported: boolean;
	loading: boolean;
	onRefresh: () => void;
}) {
	const t = useT();
	if (!supported) return undefined;
	return (
		<span className="v2-fold-tools">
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
	const processArtifacts = useMemo(
		() => run?.artifacts.map(({ path, title, endedAt }) => ({ path, title, endedAt })) ?? [],
		[run?.artifacts],
	);
	const deliverableGroups = useDeliverableGroups(processArtifacts);
	const provenanceChains = useProvenanceChains();
	const deliverableFiles = useMemo(
		() => deliverableGroups.flatMap((group) => [group.latest, ...group.history].map((item) => item.file)),
		[deliverableGroups],
	);
	const refreshSignal = `${run?.state ?? "idle"}:${run?.doneCount ?? 0}:${ctx.isStreaming ? 1 : 0}:${ctx.messageCount}:${deliverableFiles.length}`;
	const workspaceTree = useWorkspaceTree(ctx.cwd, refreshSignal);

	return (
		<section className="v2-sync" data-testid="v2-sync-panel" aria-label={t("message.v2.panel.title")}>
			<TaskSection ctx={ctx} chainNodes={chainNodes} />
			{deliverableGroups.length > 0 && (
				<Fold
					title={t("message.v2.panel.deliverablesTitle")}
					tool={<CountBadge count={deliverableGroups.length} />}
					testId="v2-pane-deliverables"
				>
					<DeliverablesPanel groups={deliverableGroups} />
				</Fold>
			)}
			<Fold
				title={t("message.v2.panel.folders")}
				tool={
					<FolderFoldTools
						supported={workspaceTree.supported}
						loading={workspaceTree.rootLoading}
						onRefresh={workspaceTree.refresh}
					/>
				}
				testId="v2-pane-folders"
				defaultOpen={deliverableGroups.length === 0}
			>
				<WorkspaceFileTree cwd={ctx.cwd} deliveredFiles={deliverableFiles} tree={workspaceTree} />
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
