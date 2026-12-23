import { describe, expect, it } from "vitest";
import {
	BOT_DISPATCH_MIN_CONFIDENCE,
	botDispatchSuggestion,
	explicitReviewDispatchSuggestion,
	isExplicitReviewRequest,
	isShortDirectQuery,
} from "./bot-dispatch.ts";

describe("explicit review dispatch suggestion", () => {
	it("returns direct subagent(bot=review) instruction when user explicitly requests review", () => {
		const suggestion = botDispatchSuggestion(["knowledge-base"], 0.9, {
			prompt: "请派 review bot 对冻结计划和 results/ 结果做独立终审",
			canDelegate: true,
		});
		expect(suggestion).toContain('bot: "review"');
		expect(suggestion).toContain("do not call `tool_search` for `subagent`");
		expect(suggestion).toContain('waitMode: "async"');
	});

	it("does not trigger on negated review requests", () => {
		expect(isExplicitReviewRequest("先不需要审核，直接整理表格即可")).toBe(false);
		expect(isExplicitReviewRequest("不要派 review bot，我自己看")).toBe(false);
		expect(isExplicitReviewRequest("不派 review bot，我自己先看")).toBe(false);
		expect(isExplicitReviewRequest("这次不做终审，先跑分析")).toBe(false);
		expect(isExplicitReviewRequest("这次不终审")).toBe(false);
		expect(isExplicitReviewRequest("没必要派 review bot")).toBe(false);
		expect(isExplicitReviewRequest("取消终审")).toBe(false);
		expect(isExplicitReviewRequest("Please skip review for this draft")).toBe(false);
		expect(isExplicitReviewRequest("do not dispatch review bot yet")).toBe(false);
		expect(explicitReviewDispatchSuggestion("不需要终审", true)).toBeUndefined();
	});

	it("does not trigger when session lacks delegation permission, mention is quoted, or user asks for literature review", () => {
		expect(explicitReviewDispatchSuggestion("请派 review bot 复核结果", false)).toBeUndefined();
		expect(isExplicitReviewRequest("`派 review bot 复核`")).toBe(false);
		expect(isExplicitReviewRequest("'派 review bot 终审'")).toBe(false);
		expect(isExplicitReviewRequest("> 请派 review bot 做独立终审")).toBe(false);
		expect(isExplicitReviewRequest("请写一篇 literature review")).toBe(false);
	});
});

describe("tightened bot dispatch guards (Wave 2-A)", () => {
	it("requires confidence >= 0.85 before emitting Routing suggestion", () => {
		expect(BOT_DISPATCH_MIN_CONFIDENCE).toBe(0.85);
		expect(botDispatchSuggestion(["single-cell-omics"], 0.6)).toBeUndefined();
		expect(botDispatchSuggestion(["single-cell-omics"], 0.7)).toBeUndefined();
		expect(botDispatchSuggestion(["single-cell-omics"], 0.84)).toBeUndefined();
		expect(botDispatchSuggestion(["single-cell-omics"], undefined)).toBeUndefined();
		expect(botDispatchSuggestion(["single-cell-omics"], 0.85)).toContain("Routing suggestion:");
	});

	it("suppresses Routing suggestion for short direct Q&A / status / path queries (<= 30 chars)", () => {
		for (const q of [
			"结果文件在哪？",
			"目前状态怎么样？",
			"p值多少？",
			"where is the output file?",
			"审稿人通常关注什么？",
		]) {
			expect(isShortDirectQuery(q)).toBe(true);
			expect(botDispatchSuggestion(["writing-review"], 0.94, { prompt: q })).toBeUndefined();
			expect(botDispatchSuggestion(["single-cell-omics"], 0.94, { prompt: q })).toBeUndefined();
		}
		// Short prompt with explicit multi-step work or review cues is NOT suppressed
		for (const q of [
			"做一遍单细胞聚类分析",
			"请做多步统计分析",
			"帮我审稿并给逐条修改意见",
			"review this paper",
			"review this manuscript",
			"帮我分析这个单细胞数据",
		]) {
			expect(isShortDirectQuery(q), q).toBe(false);
		}
		expect(botDispatchSuggestion(["single-cell-omics"], 0.9, { prompt: "做一遍单细胞聚类分析" })).toContain(
			"analysis bot with playbook differential-expression",
		);
		expect(botDispatchSuggestion(["writing-review"], 0.92, { prompt: "帮我审稿并给逐条修改意见" })).toContain(
			"review bot with playbook result-review",
		);
		expect(botDispatchSuggestion(["writing-review"], 0.92, { prompt: "review this paper" })).toContain(
			"review bot with playbook result-review",
		);
		expect(isShortDirectQuery("what is a review paper?")).toBe(true);
		expect(
			botDispatchSuggestion(["writing-review"], 0.94, { prompt: "what is a review paper?" }),
		).toBeUndefined();
	});

	it("prevents pure Q&A turns from mis-triggering review bot suggestion", () => {
		const qa = "请详细解释一下 Nature 期刊审稿流程中大修和小修的区别是什么，作者通常需要怎么理解？";
		expect(botDispatchSuggestion(["writing-review"], 0.94, { prompt: qa })).toBeUndefined();

		const realReview = "请对当前目录下已经生成的差异表达结果表格、图表和统计报告做一遍完整复核与终审检查";
		expect(botDispatchSuggestion(["writing-review"], 0.94, { prompt: realReview })).toContain(
			"review bot with playbook result-review",
		);
	});
});
