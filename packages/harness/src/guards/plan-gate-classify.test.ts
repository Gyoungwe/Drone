import { describe, expect, it } from "vitest";
import { isHeavyComputeToolCall } from "./plan-gate-classify.ts";

describe("Carbon R1: plan-gate fail-closed hardening against all 8 bypass classes", () => {
	it("1A: blocks prototype-inherited execution/payload keys", () => {
		const inherited = Object.assign(Object.create({ command: "python3 fit.py" }), {
			bot: "analysis",
			readOnly: true,
			task: "只读盘点目录",
		});
		expect(isHeavyComputeToolCall("subagent", inherited)).toBe(true);
	});

	it("1B-1E: blocks mixed-case target bot keys and mixed-case batch array keys", () => {
		expect(isHeavyComputeToolCall("subagent", { Bot: "analysis", readOnly: true, task: "run DESeq2" })).toBe(
			true,
		);
		expect(isHeavyComputeToolCall("subagent", { botid: "analysis", task: "fit model" })).toBe(true);
		expect(isHeavyComputeToolCall("subagent", { targetBot: { ID: "analysis" }, task: "run DESeq2" })).toBe(
			true,
		);
		expect(
			isHeavyComputeToolCall("subagent", {
				Tasks: [{ bot: "analysis", task: "运行差异表达分析" }],
			}),
		).toBe(true);
	});
});

describe("Carbon R1: plan-gate single-mode decoy batch & session resume", () => {
	it("1F: blocks single-mode (or omitted mode) parent analysis with empty own task and decoy batch array", () => {
		expect(
			isHeavyComputeToolCall("subagent", {
				bot: "analysis",
				readOnly: true,
				steps: [{ bot: "literature", task: "search papers" }],
			}),
		).toBe(true);
		expect(
			isHeavyComputeToolCall("subagent", {
				mode: "single",
				bot: "analysis",
				readOnly: true,
				steps: [{ bot: "literature", task: "search papers" }],
			}),
		).toBe(true);
		// Explicit parallel batch mode with all-readonly children remains allowed
		expect(
			isHeavyComputeToolCall("subagent", {
				mode: "parallel",
				bot: "analysis",
				tasks: [{ task: "只读盘点目录结构" }, { task: "read-only inventory of fixture files" }],
			}),
		).toBe(false);
	});

	it("1G & R2-2: blocks sessionId/runId/dispatchId follow-up even with decoy bot:literature unless read-only", () => {
		expect(
			isHeavyComputeToolCall("subagent", {
				sessionId: "live-s1",
				task: "现在直接运行 DESeq2 差异表达与统计拟合建模",
			}),
		).toBe(true);
		expect(
			isHeavyComputeToolCall("subagent", {
				bot: "literature",
				sessionId: "live-analysis-session",
				task: "运行 DESeq2 差异表达拟合建模",
			}),
		).toBe(true);
		expect(isHeavyComputeToolCall("subagent", { runId: "r1", task: "分析一下" })).toBe(true);
		expect(
			isHeavyComputeToolCall("subagent", {
				sessionId: "live-s1",
				task: "只读查看已有元数据表头列名",
			}),
		).toBe(false);
		expect(
			isHeavyComputeToolCall("subagent", {
				sessionId: "live-s1",
				bot: "literature",
				task: "只读查看文献列表摘要",
			}),
		).toBe(false);
	});
});

describe("Carbon R2: plan-gate multi-target & duplicate mode hardening", () => {
	it("R2-1 & R2-3: blocks multi-target-key priority bypass and duplicate mixed-case MODE/mode bypass", () => {
		expect(
			isHeavyComputeToolCall("subagent", {
				agent: "literature",
				bot: "analysis",
				task: "运行 DESeq2 差异表达拟合建模",
			}),
		).toBe(true);
		expect(
			isHeavyComputeToolCall("subagent", {
				MODE: "parallel",
				mode: "single",
				bot: "analysis",
				steps: [{ bot: "literature", task: "search papers" }],
			}),
		).toBe(true);
	});
});

describe("Carbon R1: plan-gate nested fields, ephemeralRole, double-negation & camelCase", () => {
	it("1H: blocks 2D/nested array hidden execution fields", () => {
		expect(
			isHeavyComputeToolCall("subagent", {
				bot: "analysis",
				readOnly: true,
				task: "只读盘点",
				nested: [[{ command: "./a.out", argv: ["--fast"], exec: true, outDir: "/tmp/out" }]],
			}),
		).toBe(true);
	});

	it("1I: inspects ephemeralRole.brief and targetBot nested text instead of skipping them", () => {
		expect(
			isHeavyComputeToolCall("subagent", {
				ephemeralRole: { id: "analysis", name: "analysis", brief: "运行 DESeq2 拟合建模" },
				readOnly: true,
				task: "只读盘点",
			}),
		).toBe(true);
		expect(
			isHeavyComputeToolCall("subagent", {
				ephemeralRole: { id: "analysis", name: "analysis", brief: "仅只读盘点文件清单" },
				readOnly: true,
				task: "只读盘点",
			}),
		).toBe(false);
	});

	it("1J-1K: blocks Chinese and English double-negation heavy compute prompts", () => {
		expect(
			isHeavyComputeToolCall("subagent", {
				bot: "analysis",
				readOnly: true,
				task: "先只读盘点目录，对缺失值不得不计算均值并不得不修改表头",
			}),
		).toBe(true);
		expect(
			isHeavyComputeToolCall("subagent", {
				bot: "analysis",
				readOnly: true,
				task: "read-only inspect, not without running and not without modifying outputs",
			}),
		).toBe(true);
	});

	it("1L: blocks camelCase heavy compute verbs (runDESeq2, fitModel, executeScript, writeOutput)", () => {
		expect(
			isHeavyComputeToolCall("subagent", {
				bot: "analysis",
				readOnly: true,
				task: "read-only inspect then runDESeq2 and fitModel",
			}),
		).toBe(true);
		expect(
			isHeavyComputeToolCall("subagent", {
				bot: "analysis",
				task: "readOnlyCheck and executeScript to writeOutput",
			}),
		).toBe(true);
	});
});
