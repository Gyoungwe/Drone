import type { HandoffVerdict } from "@drone/shared";

/**
 * 检索类工具（读、搜、查）：名字里有 search / read / grep / find / fetch / lookup / query 这一段，
 * 如 `knowledge_search`、`research_read_source`、内置 `read`、`grep`。
 */
const RETRIEVAL = /(?:^|_)(?:search|read|grep|find|fetch|lookup|query)(?:_|$)/;

interface BranchEntry {
	type?: string;
	message?: { role?: string; toolName?: unknown; isError?: unknown };
}

export interface RetrievalOutcome {
	/** 这次子会话里调过的检索类工具结果条数。 */
	attempted: number;
	/** 其中失败的条数。 */
	failed: number;
	/** 失败过的工具名（去重，按首次出现）。 */
	failedTools: string[];
}

/** 从子会话当前分支数工具结果：宿主自己看到的成败，不看 bot 怎么说。 */
export function retrievalOutcome(entries: readonly unknown[]): RetrievalOutcome {
	const outcome: RetrievalOutcome = { attempted: 0, failed: 0, failedTools: [] };
	for (const entry of entries as readonly BranchEntry[]) {
		const message = entry?.type === "message" ? entry.message : undefined;
		if (message?.role !== "toolResult" || typeof message.toolName !== "string") continue;
		if (!RETRIEVAL.test(message.toolName)) continue;
		outcome.attempted += 1;
		if (message.isError !== true) continue;
		outcome.failed += 1;
		if (!outcome.failedTools.includes(message.toolName)) outcome.failedTools.push(message.toolName);
	}
	return outcome;
}

/**
 * bot 自报 pass、而这次子会话里的检索类工具一次都没成功：宿主不照收，记为 blocked
 * （现有结论枚举里只有它表示「没能做成」；issue 是「做了、发现了问题」，不贴切）。其余情况原样返回。
 */
export function verifiedVerdict(
	claimed: HandoffVerdict,
	outcome: RetrievalOutcome,
): { verdict: HandoffVerdict; note?: string } {
	if (claimed !== "pass" || outcome.attempted === 0 || outcome.failed < outcome.attempted)
		return { verdict: claimed };
	return {
		verdict: "blocked",
		note: `Recorded as blocked, not pass: every retrieval tool call in this run failed (${outcome.failedTools.join(", ")}), so the host cannot accept a pass.`,
	};
}
