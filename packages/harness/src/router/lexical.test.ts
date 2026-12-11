import { describe, expect, it } from "vitest";
import { bm25Scores, lexicalCoverage, tokenize } from "./lexical.ts";

describe("CJK lexical recall", () => {
	it("indexes Chinese bigrams and mixed scRNA-seq tokens", () => {
		const tokens = tokenize("scRNA-seq 差异表达");
		expect(tokens).toContain("scrna-seq");
		expect(tokens).toContain("差异");
		expect(tokens).toContain("异表");
		expect(lexicalCoverage("scRNA-seq 差异表达", "单细胞 scRNA-seq 差异表达分析")).toBe(1);
		expect(bm25Scores("肺肠轴靶标", ["肺肠轴靶标基因分析"])[0]).toBeGreaterThan(0);
	});

	it("returns finite zero scores for empty, punctuation-only, and one-character inputs", () => {
		for (const query of ["", "！？；，、", "图"]) {
			const scores = bm25Scores(query, ["中文候选", "scRNA-seq"]);
			expect(scores.every(Number.isFinite)).toBe(true);
			expect(scores).toEqual([0, 0]);
			expect(Number.isFinite(lexicalCoverage(query, "候选文本"))).toBe(true);
		}
		expect(bm25Scores("中文", [])).toEqual([]);
	});
});
