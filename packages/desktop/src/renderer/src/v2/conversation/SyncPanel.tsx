import { basenameOf, type DeliveredFile, localResourceHref } from "@drone/shared";
import { useMemo } from "react";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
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

function TraceArtifacts({ files, cwd }: { files: readonly DeliveredFile[]; cwd: string | null }) {
	const t = useT();
	const openPreview = useUiStore((s) => s.openResourcePreview);
	if (!files.length) return null;
	return (
		<div>
			{files.map((file) => {
				const href = localResourceHref(file.path) ?? file.path;
				return (
					<button
						key={file.path}
						type="button"
						className="v2-trace-artifact"
						onClick={() =>
							openPreview({ href, label: file.title || basenameOf(file.path), cwd: cwd ?? undefined })
						}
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
						<span className="v2-art-count">{chainNodes.length}</span>
					</div>
					<ChainTrajectorySection nodes={chainNodes} />
				</div>
			)}
		</section>
	);
}

/**
 * 会话右侧统一单栏（无栏目页签）：
 * ① Task 任务清单（+ 紧凑子代理联动节点）
 * ② 本轮交付产物与工作目录文件
 * ③ 上下文（Token 用量与记忆/文件分项）
 */
export function SyncPanel({ run = null }: SyncPanelProps) {
	const t = useT();
	const ctx = usePaneContext();
	const chainNodes = useSessionChainNodes(run);
	const provenanceChains = useProvenanceChains();
	const folders = useMemo(() => outputFolders(ctx.deliveries, ctx.cwd), [ctx.deliveries, ctx.cwd]);
	const turnArtifacts = run?.artifacts.length ? run.artifacts : ctx.deliveries;

	return (
		<section className="v2-sync" data-testid="v2-sync-panel" aria-label={t("message.v2.panel.title")}>
			<TaskSection ctx={ctx} chainNodes={chainNodes} />
			{turnArtifacts.length > 0 && (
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
			<Fold title={t("message.v2.panel.folders")} testId="v2-pane-folders">
				<FoldersTree cwd={ctx.cwd} folders={folders} />
			</Fold>
			<Fold
				title={t("message.v2.phase4.provenance.title")}
				tool={
					provenanceChains.length > 0 ? (
						<span className="v2-art-count">
							{t("message.v2.phase4.provenance.count", { count: provenanceChains.length })}
						</span>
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
