import { describe, expect, it } from "vitest";
import {
	botDispatchSuggestion,
	explicitReviewDispatchSuggestion,
	isExplicitReviewRequest,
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
