import { domainById, isMetaConversation } from "@gyoungwe/drone-contracts";
import { describe, expect, it } from "vitest";

describe("scientific-rigor-null-first domain routing", () => {
	const statsMl = domainById("stats-ml");

	it("matches statistical permutation, null control, p-value, and FDR queries in stats-ml", () => {
		expect(statsMl).toBeDefined();
		for (const prompt of [
			"请用置换检验验证这个基因表达差异",
			"需要做零假设对照来排除假阳性",
			"Run a full-pipeline permutation test and check empirical p-value",
			"Compute null distribution and BH-FDR across 18000 genes",
		]) {
			expect(isMetaConversation(prompt)).toBe(false);
			expect(statsMl?.strong.test(prompt)).toBe(true);
		}
	});

	it("does not trigger stats-ml for casual chat or plain coding questions", () => {
		expect(statsMl).toBeDefined();
		for (const prompt of [
			"你好，今天天气怎么样",
			"总结一下",
			"帮我修一下这个 TypeScript import 报错",
			"帮我修一下 propValue 未定义的报错",
			"Why is mapValue undefined when reading tempValue in fdRead?",
			"git rebase 怎么解决冲突",
			"Explain how React useEffect cleanup works",
		]) {
			expect(statsMl?.strong.test(prompt)).toBe(false);
		}
	});
});
