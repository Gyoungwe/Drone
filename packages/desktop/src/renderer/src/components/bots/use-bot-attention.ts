import { useMemo } from "react";
import { useAskCountsStore } from "../../stores/ask-counts";
import type { BotRow } from "../../stores/bots";
import { useSubagentsStore } from "../../stores/subagents";
import { countRunsNeedingUser, runBelongsTo } from "./bot-status";

/** 导航入口的数字：所有会话里正在等用户回复或审批的 bot 工作。 */
export function useBotAttentionCount(): number {
	const runs = useSubagentsStore((s) => s.runsBySession);
	const asks = useAskCountsStore((s) => s.bySession);
	return useMemo(() => countRunsNeedingUser(runs, asks), [runs, asks]);
}

/** 名册每行「有 N 件事等你定」的 N（按行键）。 */
export function useBotWaitingCounts(rows: readonly BotRow[]): Record<string, number> {
	const runs = useSubagentsStore((s) => s.runsBySession);
	const asks = useAskCountsStore((s) => s.bySession);
	return useMemo(
		() =>
			Object.fromEntries(
				rows.map((row) => [row.key, countRunsNeedingUser(runs, asks, (run) => runBelongsTo(run, row.bot))]),
			),
		[rows, runs, asks],
	);
}
