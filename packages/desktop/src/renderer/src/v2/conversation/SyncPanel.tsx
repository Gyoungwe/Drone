import type { DeliveredFile } from "@drone/shared";
import { useMemo } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { CountBadge, V2Button } from "../primitives";
import { ChainTrajectorySection } from "./ChainTrajectorySection";
import { ClaimEvidenceInspector, useProvenanceChains } from "./ClaimEvidenceInspector";
import { ContextView } from "./ContextView";
import { extractChainNodesFromRuns } from "./chain-trajectory";
import { TodoChecklist } from "./PaneProgress";
import { Fold, FoldersTree } from "./PaneSections";
import { outputFolders } from "./pane-model";
import type { RunModel } from "./process-model";
import { usePaneContext } from "./use-pane-context";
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
		return extractChainNodesFromRuns([...msgRuns, ...streamRuns], run?.chain ?? []);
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

/**
 * 会话右侧统一单栏（无栏目页签）：
 * ① Task 任务清单（+ 聚合子代理联动行）
 * ② 工作目录（本会话全部交付文件按目录归并，去重）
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
	const folders = useMemo(() => outputFolders(mergedFiles, ctx.cwd), [mergedFiles, ctx.cwd]);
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
					mergedFiles.length > 0 ? (
						<span className="v2-fold-tools">
							<CountBadge
								count={t("message.v2.deliverables.count", { count: mergedFiles.length })}
								testId="v2-pane-folders-count"
							/>
							<V2Button
								variant="ghost"
								size="xs"
								onClick={(e) => {
									e.preventDefault();
									e.stopPropagation();
									revealFirst();
								}}
								title={t("message.v2.deliverables.openAll")}
							>
								{t("message.v2.deliverables.openAll")}
							</V2Button>
						</span>
					) : undefined
				}
				testId="v2-pane-folders"
			>
				<FoldersTree cwd={ctx.cwd} folders={folders} />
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
