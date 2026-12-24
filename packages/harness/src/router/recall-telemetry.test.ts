import { describe, expect, it } from "vitest";
import { buildContextRecallEntry } from "./recall-telemetry.ts";
import type { PreTurnRecallResult, RecallCandidateItem } from "./recall-types.ts";

function makeRecall(injectedCandidates: readonly RecallCandidateItem[]): PreTurnRecallResult {
	return {
		projectTags: "project:demo",
		engine: "laya-local",
		recallGate: { needVault: true, needSessionRecall: true, needTemporal: false },
		recallRerank: { totalCandidates: injectedCandidates.length, keptCount: injectedCandidates.length },
		trace: {
			injectedCandidates,
			userPrompt: "check previous pipeline notes",
		},
	};
}

describe("buildContextRecallEntry", () => {
	it("excludes raw branch conversation excerpts, shell commands, and fenced code blocks from memoryTitles", () => {
		const entry = buildContextRecallEntry(
			makeRecall([
				{ id: "s1", source: "session", summary: "python3 script.py" },
				{ id: "s2", source: "session", summary: "chmod +x run.sh" },
				{ id: "s3", source: "temporal", summary: "cd /tmp && ls" },
				{ id: "s4", source: "session", summary: "```bash\npython3 train.py --epochs 10\n```" },
				{ id: "s5", source: "session", summary: "$ npm run build" },
				{ id: "s6", source: "session", summary: "NODE_ENV=test pytest tests/" },
				{ id: "s7", source: "session", summary: "Tool observation: bash; re-read original source" },
				{ id: "s8", source: "session", summary: "[2026-12-24 10:15:02] INFO worker started" },
				{ id: "s9", source: "session", summary: "import pandas as pd" },
				{ id: "s10", source: "session", summary: "上轮讨论了单细胞聚类分辨率设置为 0.6" },
			]),
		);

		expect(entry).toBeDefined();
		expect(entry?.memoryTitles).toEqual([]);
		expect(entry?.sessionExcerpts).toEqual(["上轮讨论了单细胞聚类分辨率设置为 0.6"]);
	});

	it("preserves, cleans, and deduplicates genuine curated memories and knowledge notes", () => {
		const entry = buildContextRecallEntry(
			makeRecall([
				{ id: "m1", source: "session", title: "绘图口径", summary: "统一使用 theme_classic" },
				{ id: "m2", source: "session", title: "绘图口径", summary: "重复条目" },
				{ id: "m3", source: "temporal", title: "Python 环境约定", summary: "使用 bio311" },
				{ id: "m4", source: "session", title: "2026-12-24 实验记录", summary: "批次一质控通过" },
				{ id: "m5", source: "session", title: "修改 plot.R", summary: "调整字号" },
				{ id: "m6", source: "session", title: "python3 script.py", summary: "raw command in title" },
				{ id: "m7", source: "session", title: "chmod +x run.sh", summary: "raw command in title" },
				{ id: "m8", source: "session", title: "cd /tmp && ls", summary: "raw command in title" },
				{ id: "m9", source: "session", title: "```ts\nconst x = 1;\n```", summary: "fenced code" },
				{
					id: "v1",
					source: "vault",
					path: "notes/atac-qc.md",
					title: "ATAC QC 阈值",
					summary: "FRiP >= 0.25",
				},
				{
					id: "v2",
					source: "vault",
					path: "notes/atac-qc.md",
					title: "ATAC QC 阈值",
					summary: "duplicate vault path",
				},
				{
					id: "v3",
					source: "vault",
					path: "notes/rnaseq.md",
					title: "RNA-seq 归一化规范",
					summary: "DESeq2 median of ratios",
				},
			]),
		);

		expect(entry?.memoryTitles).toEqual([
			"绘图口径",
			"Python 环境约定",
			"2026-12-24 实验记录",
			"修改 plot.R",
		]);
		expect(entry?.knowledgeItems).toEqual([
			{ path: "notes/atac-qc.md", title: "ATAC QC 阈值" },
			{ path: "notes/rnaseq.md", title: "RNA-seq 归一化规范" },
		]);
		expect(entry?.knowledgeCount).toBe(2);
		expect(entry).not.toHaveProperty("sessionExcerpts");
	});

	it("handles long adversarial input in linear time without backtracking", () => {
		const longNoise = `${"a".repeat(20_000)} && ${"b".repeat(20_000)}`;
		const startedAt = performance.now();
		const entry = buildContextRecallEntry(
			makeRecall([{ id: "adv", source: "session", title: longNoise, summary: longNoise }]),
		);
		expect(performance.now() - startedAt).toBeLessThan(100);
		expect(entry?.memoryTitles).toEqual([]);
	});
});
