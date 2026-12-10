import type { SubagentRunUi } from "@drone/shared";
import { useMemo, useState } from "react";
import { BotChainInspectorModal } from "./BotChainInspectorModal";
import {
	type ChainNode,
	extractChainNodesFromRuns,
	groupChainNodesByBot,
	mergeSubagentRunsByRunId,
} from "./chain-trajectory";
import { SubagentDispatchCard } from "./SubagentDispatchCard";

/** 主对话流与历史消息共用的子 Bot 卡片列表。 */
export function SubagentRunsStrip({
	runs,
	outputs,
	chain,
}: {
	runs: readonly SubagentRunUi[];
	outputs?: Record<string, string>;
	chain?: readonly ChainNode[];
}) {
	const [inspectTarget, setInspectTarget] = useState<{ botId: string; runId?: string } | null>(null);
	const uniqueRuns = useMemo(() => mergeSubagentRunsByRunId(runs), [runs]);
	const groups = useMemo(() => {
		const nodes = chain?.length ? [...chain] : extractChainNodesFromRuns(uniqueRuns);
		return groupChainNodesByBot(nodes);
	}, [chain, uniqueRuns]);
	return (
		<>
			<div className="v2-subrun-strip" data-testid="v2-process-subagents">
				{uniqueRuns.map((run) => {
					const botId = run.to ?? run.agent;
					const output = (run.runId ? outputs?.[run.runId] : undefined) ?? outputs?.[run.key] ?? run.summary;
					return (
						<SubagentDispatchCard
							key={run.runId ?? run.key}
							run={run}
							output={output}
							onInspect={() => setInspectTarget({ botId, runId: run.runId ?? run.key })}
						/>
					);
				})}
			</div>
			{inspectTarget && groups.length > 0 && (
				<BotChainInspectorModal
					groups={groups}
					initialBotId={inspectTarget.botId}
					initialRunId={inspectTarget.runId}
					onClose={() => setInspectTarget(null)}
				/>
			)}
		</>
	);
}
