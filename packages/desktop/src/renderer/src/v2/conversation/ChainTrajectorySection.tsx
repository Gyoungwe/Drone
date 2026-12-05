import { useState } from "react";
import { BotAvatar, type BotRing, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { HandoffCard } from "../../components/bots/HandoffCard";
import { useHandoff } from "../../components/bots/use-handoff";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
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

function ringForNode(node: ChainNode): BotRing {
	if (node.status === "running") return "working";
	if (node.status === "error" || node.verdict === "blocked") return "failed";
	if (node.verdict === "issue") return "waiting";
	return "none";
}

/** B2b：执行轨迹页签内的紧凑子代理联动列表（单行 V2 昆虫头像 + 状态徽标 + 可展开任务详情与 handoff 结论）。 */
export function ChainTrajectorySection({ nodes }: { nodes: readonly ChainNode[] }) {
	const t = useT();
	const botRows = useBotsStore((s) => s.rows);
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
					const matchedAvatar = botRows.find((row) => row.bot.id === node.to || row.bot.name === node.to)?.bot
						.avatar;
					return (
						<li
							key={node.id}
							className={`v2-chain-row ${tone}`}
							style={{ paddingLeft: `${8 + node.depth * 12}px` }}
							data-testid="v2-chain-node"
							data-depth={node.depth}
						>
							<div className="v2-chain-main">
								<BotAvatar
									kind={resolveBotAvatar(matchedAvatar, node.to)}
									size={24}
									ring={ringForNode(node)}
								/>
								<span className="v2-chain-route" title={`${node.from} → ${node.to}`}>
									{node.from} → {node.to}
								</span>
								{node.round != null && (
									<span className="v2-chain-round">
										{t("message.v2.panel.chainRound", { n: node.round })}
									</span>
								)}
								<span className={`v2-chain-verdict ${tone}`}>{verdictLabel}</span>
							</div>
							{(node.task || node.handoffId) && (
								<div className="v2-chain-foot">
									{node.task && (
										<details className="v2-chain-details">
											<summary className="v2-chain-summary">{node.task}</summary>
											<p className="v2-chain-brief">{node.task}</p>
										</details>
									)}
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
								</div>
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
