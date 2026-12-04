import { useState } from "react";
import { HandoffCard } from "../../components/bots/HandoffCard";
import { useHandoff } from "../../components/bots/use-handoff";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import type { ChainNode } from "./chain-trajectory";

function HandoffModal({ handoffId, onClose }: { handoffId: string; onClose: () => void }) {
	const t = useT();
	const handoff = useHandoff(handoffId);
	return (
		<EditorialModal
			open
			size="lg"
			title={t("handoffs.card.title")}
			subtitle={handoffId}
			onClose={onClose}
			actions={[{ label: t("common.close"), variant: "primary", onClick: onClose }]}
		>
			<HandoffCard handoff={handoff} running={false} />
		</EditorialModal>
	);
}

/** B2b：执行轨迹页签内的多层子代理链式调用视图（按 parentRunId 缩进，可点开对应 handoff 结论）。 */
export function ChainTrajectorySection({ nodes }: { nodes: readonly ChainNode[] }) {
	const t = useT();
	const [inspectHandoffId, setInspectHandoffId] = useState<string | null>(null);
	if (!nodes.length) return null;
	return (
		<>
			<ol className="v2-chain-list" data-testid="v2-chain-trajectory">
				{nodes.map((node) => {
					const tone =
						node.verdict === "pass"
							? "is-pass"
							: node.verdict === "issue"
								? "is-issue"
								: node.verdict === "blocked" || node.status === "error"
									? "is-blocked"
									: node.status === "running"
										? "is-running"
										: "is-done";
					const verdictLabel = node.verdict
						? t(`handoffs.verdict.${node.verdict}`)
						: node.status === "running"
							? t("message.subagent.running")
							: node.status === "error"
								? t("message.subagent.failed")
								: t("message.subagent.done");
					return (
						<li
							key={node.id}
							className={`v2-chain-row ${tone}`}
							style={{ paddingLeft: `${8 + node.depth * 14}px` }}
							data-testid="v2-chain-node"
							data-depth={node.depth}
						>
							<div className="v2-chain-main">
								<span className="v2-chain-route">
									{node.from} → {node.to}
								</span>
								{node.round != null && (
									<span className="v2-chain-round">
										{t("message.v2.panel.chainRound", { n: node.round })}
									</span>
								)}
								<span className={`v2-chain-verdict ${tone}`}>{verdictLabel}</span>
							</div>
							{node.task && <p className="v2-chain-task">{node.task}</p>}
							{node.handoffId && (
								<button
									type="button"
									className="v2-chain-handoff-btn"
									data-testid="v2-chain-open-handoff"
									onClick={() => setInspectHandoffId(node.handoffId ?? null)}
								>
									{t("message.v2.panel.viewHandoff")}
								</button>
							)}
						</li>
					);
				})}
			</ol>
			{inspectHandoffId && (
				<HandoffModal handoffId={inspectHandoffId} onClose={() => setInspectHandoffId(null)} />
			)}
		</>
	);
}
