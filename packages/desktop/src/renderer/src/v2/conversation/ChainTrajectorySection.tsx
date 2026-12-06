import { useMemo, useState } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import {
	BotChainInspectorModal,
	chainNodeRing,
	chainNodeStatusLabel,
	chainNodeTone,
} from "./BotChainInspectorModal";
import { type ChainNode, groupChainNodesByBot } from "./chain-trajectory";

/** 右栏紧凑子代理联动列表：按目标 Bot 累计聚合（`analysis ×4`），点击展开历次联动交互详情弹窗。 */
export function ChainTrajectorySection({ nodes }: { nodes: readonly ChainNode[] }) {
	const t = useT();
	const botRows = useBotsStore((s) => s.rows);
	const groups = useMemo(() => groupChainNodesByBot(nodes), [nodes]);
	const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
	if (!groups.length) return null;

	return (
		<>
			<ol className="v2-chain-list" data-testid="v2-chain-trajectory">
				{groups.map((group) => {
					const latest = group.latest;
					const tone = chainNodeTone(latest);
					const statusLabel = chainNodeStatusLabel(latest, t);
					const matchedAvatar = botRows.find((r) => r.bot.id === group.botId || r.bot.name === group.botId)
						?.bot.avatar;
					return (
						<li key={group.botId} className={`v2-chain-row ${tone}`} data-testid="v2-chain-node">
							<button
								type="button"
								className="v2-chain-bot-btn"
								data-testid="v2-chain-bot-row"
								data-bot={group.botId}
								data-count={group.count}
								onClick={() => setSelectedBotId(group.botId)}
								title={t("message.v2.panel.chainOpenHint", { bot: group.botId, count: group.count })}
							>
								<BotAvatar
									kind={resolveBotAvatar(matchedAvatar, group.botId)}
									size={24}
									ring={chainNodeRing(latest)}
								/>
								<span className="v2-chain-route">{group.botId}</span>
								<span className="v2-chain-count tabular-nums">×{group.count}</span>
								<span className={`v2-chain-verdict ${tone}`}>{statusLabel}</span>
							</button>
						</li>
					);
				})}
			</ol>
			{selectedBotId && (
				<BotChainInspectorModal
					groups={groups}
					initialBotId={selectedBotId}
					onClose={() => setSelectedBotId(null)}
				/>
			)}
		</>
	);
}
