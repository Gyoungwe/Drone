import type { SubagentRunUi } from "@drone/shared";
import { useMemo, useState } from "react";
import { useSessionsStore } from "../../stores/sessions";
import {
	mergeRunsWithLifecycle,
	selectParentLifecycleRuns,
	useSubagentSessionsStore,
} from "../../stores/subagent-sessions";
import { BotChainInspectorModal } from "./BotChainInspectorModal";
import {
	type ChainNode,
	extractChainNodesFromRuns,
	groupChainNodesByBot,
	mergeSubagentRunsByRunId,
} from "./chain-trajectory";
import { SubagentDispatchCard } from "./SubagentDispatchCard";
import { resolveChildSessionId } from "./subagent-lifecycle-view";

/** 主对话流与历史消息共用的子 Bot 卡片列表。 */
export function SubagentRunsStrip({
	runs,
	outputs,
	chain,
	parentSessionId: explicitParentSessionId,
}: {
	runs: readonly SubagentRunUi[];
	outputs?: Record<string, string>;
	chain?: readonly ChainNode[];
	parentSessionId?: string | null;
}) {
	const [inspectTarget, setInspectTarget] = useState<{ botId: string; runId?: string } | null>(null);
	const storeParentSessionId = useSessionsStore((s) => s.activeSessionId);
	const parentSessionId =
		explicitParentSessionId !== undefined ? explicitParentSessionId : storeParentSessionId;
	const lifecycleRuns = useSubagentSessionsStore((s) => selectParentLifecycleRuns(s, parentSessionId));
	const uniqueRuns = useMemo(
		() => mergeRunsWithLifecycle(mergeSubagentRunsByRunId(runs), lifecycleRuns),
		[runs, lifecycleRuns],
	);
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
					const childSessionId = resolveChildSessionId(run);
					const resolvedParentId = run.parentSessionId ?? parentSessionId;
					const openSession =
						childSessionId && resolvedParentId
							? () => {
									void useSubagentSessionsStore.getState().openChildView({
										parentSessionId: resolvedParentId,
										childSessionId,
										runId: run.runId,
										botName: run.botName ?? botId,
										run,
									});
								}
							: undefined;
					return (
						<SubagentDispatchCard
							key={run.runId ?? run.key}
							run={run}
							output={output}
							onInspect={() => setInspectTarget({ botId, runId: run.runId ?? run.key })}
							onOpenSession={openSession}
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
