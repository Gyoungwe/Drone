import { useEffect, useMemo } from "react";
import { useAskCountsStore } from "../../stores/ask-counts";
import type { BotRow } from "../../stores/bots";
import { countWaitingHandoffs, useHandoffAttentionStore } from "../../stores/handoff-attention";
import { useSessionsStore } from "../../stores/sessions";
import { useSubagentsStore } from "../../stores/subagents";
import { countRunsNeedingUser, runBelongsTo } from "./bot-status";

/** 「卡住了且带问题」的交接：读全局与当前项目各 bot 最近的交接（换项目时补读），之后跟着变化事件更新。 */
function useWaitingHandoffs(): Record<string, string> {
	const cwd = useSessionsStore((s) => s.cwd);
	useEffect(() => {
		void useHandoffAttentionStore.getState().start(cwd);
	}, [cwd]);
	return useHandoffAttentionStore((s) => s.waiting);
}

/** 导航入口的数字：所有会话里正在等用户回复或审批的 bot 工作 + 卡住了且带问题的交接。 */
export function useBotAttentionCount(): number {
	const runs = useSubagentsStore((s) => s.runsBySession);
	const asks = useAskCountsStore((s) => s.bySession);
	const handoffs = useWaitingHandoffs();
	return useMemo(
		() => countRunsNeedingUser(runs, asks) + countWaitingHandoffs(handoffs),
		[runs, asks, handoffs],
	);
}

/** 名册每行「有 N 件事等你定」的 N（按行键）。 */
export function useBotWaitingCounts(rows: readonly BotRow[]): Record<string, number> {
	const runs = useSubagentsStore((s) => s.runsBySession);
	const asks = useAskCountsStore((s) => s.bySession);
	const handoffs = useWaitingHandoffs();
	return useMemo(
		() =>
			Object.fromEntries(
				rows.map((row) => [
					row.key,
					countRunsNeedingUser(runs, asks, (run) => runBelongsTo(run, row.bot)) +
						countWaitingHandoffs(handoffs, row.bot.id),
				]),
			),
		[rows, runs, asks, handoffs],
	);
}
