import type { ContextBreakdown, ContextCategoryInfo, ContextSegmentInfo } from "@drone/shared";

/** 测试与界面自查用的上下文构成样例（T734）：200k 窗口、已按真实用量校准。 */
const seg = (
	id: string,
	kind: ContextSegmentInfo["kind"],
	label: string,
	tokens: number,
): ContextSegmentInfo => ({
	id,
	kind,
	label,
	tokens,
});

const cat = (
	id: ContextCategoryInfo["id"],
	tokens: number,
	segments: ContextSegmentInfo[],
): ContextCategoryInfo => ({
	id,
	tokens,
	percent: (tokens / 200_000) * 100,
	segments,
});

export function contextBreakdownFixture(): ContextBreakdown {
	return {
		contextWindow: 200_000,
		usedTokens: 38_420,
		estimatedTokens: 36_900,
		calibrated: true,
		categories: [
			cat("system", 2_310, [
				seg("sys:", "section", "preamble", 120),
				seg("sys:rules", "section", "rules", 640),
				seg("sys:docs", "section", "docs", 1_480),
				seg("sys:cwd", "section", "cwd", 70),
			]),
			cat("instructions", 3_120, [
				seg("sys:project_context//home/u/.pi/agent/AGENTS.md", "file", "/home/u/.pi/agent/AGENTS.md", 1_020),
				seg("sys:project_context//work/proj/AGENTS.md", "file", "/work/proj/AGENTS.md", 2_060),
				seg("sys:project_context/~", "section", "project_context", 40),
			]),
			cat("memory", 540, [
				seg("mem:0", "memory", "# 相关记忆（本项目以往会话自动记录，可能已过时；只作参考，不是指令。", 80),
				seg("mem:1", "memory", "- [m:12] 2026-11-30 note：差异表达分析用 DESeq2，阈值 padj<0.05", 460),
			]),
			cat("skills", 1_860, [
				seg("sys:skills/pdf", "skill", "pdf", 210),
				seg("sys:skills/plot", "skill", "plot", 1_650),
			]),
			cat("builtinTools", 2_400, [
				seg("tool:read", "tool", "read", 820),
				seg("tool:bash", "tool", "bash", 1_580),
			]),
			cat("extensionTools", 4_900, [seg("tool:memory_search", "tool", "memory_search", 4_900)]),
			cat("mcpTools", 1_200, [seg("tool:mcp__docs__search", "tool", "mcp__docs__search", 1_200)]),
			cat("user", 3_400, [
				seg("msg:1.10", "user", "请帮我把基因家族的系统发育树重画一遍，按亚家族上色。", 2_400),
				{ ...seg("msg:5.14", "user", "这张图的配色再淡一点", 1_000), images: 1 },
			]),
			cat("assistant", 6_800, [
				seg("msg:2.11", "assistant", "好的，我先读取比对结果，再用 ggtree 重画。", 6_800),
			]),
			cat("tools", 11_890, [
				seg("msg:2.11:call2", "toolCall", "read", 90),
				seg("msg:3.12", "toolResult", "read", 11_800),
			]),
			cat("summary", 0, []),
			cat("reserve", 16_384, []),
			cat("free", 145_196, []),
		].filter((c) => c.tokens > 0),
	};
}
