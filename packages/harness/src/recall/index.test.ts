import { describe, expect, it } from "vitest";
import { recallFromBranch } from "./index.ts";

const branch = [
	{
		type: "message",
		id: "analysis-data",
		timestamp: "2026-12-01T10:00:00.000Z",
		message: { role: "assistant", content: "之前分析采用的数据来源是 TCGA 和 GTEx。" },
	},
	{
		type: "message",
		id: "lung-gut-axis",
		timestamp: "2026-12-02T10:00:00.000Z",
		message: { role: "assistant", content: "新辅助治疗对肺肠轴菌群和候选靶标基因的分析记录。" },
	},
	{
		type: "message",
		id: "plotting",
		timestamp: "2026-12-03T10:00:00.000Z",
		message: { role: "assistant", content: "火山图使用 ggplot2 绘制。" },
	},
];

describe("recallFromBranch CJK retrieval", () => {
	it("finds relevant history for unspaced Chinese questions", () => {
		expect(recallFromBranch(branch, "之前的分析用的哪些数据").map((hit) => hit.sourceId)).toContain(
			"analysis-data",
		);
		expect(recallFromBranch(branch, "新辅助治疗肺肠轴靶标基因").map((hit) => hit.sourceId)).toContain(
			"lung-gut-axis",
		);
	});

	it("returns no hit for an unrelated request", () => {
		expect(recallFromBranch(branch, "天体物理黑洞观测")).toEqual([]);
	});
});
