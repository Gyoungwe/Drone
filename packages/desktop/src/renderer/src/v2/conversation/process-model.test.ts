import type { ChatRow, ProcessSegment, UIToolCall } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { deriveRun, estimateProgress, stepKindOf, stepsFromRows } from "./process-model";
import { stepTitle } from "./step-text";

const tool = (
	name: string,
	args: string,
	state: UIToolCall["state"],
	extra: Partial<UIToolCall> = {},
): UIToolCall => ({
	key: `${name}-${args}`,
	id: name,
	name,
	args,
	output: "",
	state,
	...extra,
});

const group = (
	key: string,
	items: { thinking?: string; tools?: UIToolCall[] }[],
	working = false,
): Extract<ChatRow, { kind: "metaGroup" }> => ({
	kind: "metaGroup",
	key,
	items: items.map((i) => ({ thinking: i.thinking ?? "", tools: i.tools ?? [] })),
	working,
	endImmediately: false,
	subagentCount: 0,
});

const segment = (rows: ChatRow[], extra: Partial<ProcessSegment> = {}): ProcessSegment => ({
	kind: "process",
	key: "seg",
	rows,
	working: false,
	stages: 0,
	tools: 0,
	subagents: 0,
	categories: [],
	...extra,
});

describe("stepKindOf", () => {
	it("maps tool names to the prototype's step kinds", () => {
		expect(stepKindOf("subagent")).toBe("bot");
		expect(stepKindOf("deliver_files")).toBe("artifact");
		expect(stepKindOf("mcp__github__search")).toBe("mcp");
		expect(stepKindOf("memory_recall")).toBe("memory");
		expect(stepKindOf("recall")).toBe("memory");
		expect(stepKindOf("memory_save")).toBe("memory");
		expect(stepKindOf("research_prepare_knowledge")).toBe("knowledge");
		expect(stepKindOf("knowledge_read")).toBe("knowledge");
		expect(stepKindOf("obsidian_search")).toBe("knowledge");
		expect(stepKindOf("wiki_write")).toBe("knowledge");
		expect(stepKindOf("read", '{"path":".agents/skills/qc/SKILL.md"}')).toBe("skill");
		expect(stepKindOf("zotero_search")).toBe("connector");
		expect(stepKindOf("pi-research.search")).toBe("plugin");
		expect(stepKindOf("bash")).toBe("tool");
	});
});

describe("stepsFromRows", () => {
	it("turns thinking and each tool call into ordered steps with status, target and verb", () => {
		const steps = stepsFromRows([
			group("g1", [
				{
					thinking: "先读质控规则\n再跑分析",
					tools: [tool("read", '{"path":"qc.md"}', "done", { startedAt: 1, endedAt: 3 })],
				},
				{ tools: [tool("bash", '{"command":"Rscript run.R"}', "running")] },
			]),
		]);
		expect(steps.map((s) => [s.kind, s.verb, s.status, s.target])).toEqual([
			["thinking", "thinking", "done", "先读质控规则"],
			["tool", "read", "done", "qc.md"],
			["tool", "bash", "active", "Rscript run.R"],
		]);
		expect(steps[1]?.endedAt).toBe(3);
	});
});

function sampleRecallRows(): ChatRow[] {
	return [
		group("g1", [
			{
				thinking: "先查看记忆和知识库",
				tools: [
					tool("recall", '{"query":"单细胞质控"}', "done"),
					tool("memory_save", '{"action":"read","name":"绘图规范"}', "done"),
					tool("memory_save", '{"action":"save","name":"新结论"}', "done"),
					tool("memory_save", '{"action":"forget","name":"旧路径"}', "done"),
					tool("research_prepare_knowledge", '{"query":"tximport"}', "done"),
					tool("knowledge_read", '{"path":"notes/tximport-release-vignette"}', "running"),
				],
			},
		]),
		{
			kind: "message",
			key: "recall-1",
			message: {
				kind: "assistant",
				id: "recall-1",
				text: "",
				thinking: "",
				tools: [],
				timestamp: 2,
				contextRecall: {
					durableCount: 7,
					observationCount: 2,
					knowledgeCount: 2,
					memoryTitles: ["绘图口径", "修改 plot.R"],
					knowledgeItems: [
						{ path: "tximport-release-vignette", title: "tximport 指南" },
						{ path: "deseq2-notes", title: "DESeq2 笔记" },
					],
				},
			},
			metaInGroup: true,
			showActions: false,
			streaming: false,
		},
		{
			kind: "message",
			key: "jev-1",
			message: {
				kind: "assistant",
				id: "jev-1",
				text: "",
				thinking: "",
				tools: [],
				timestamp: 1,
				route: {
					domains: ["single-cell-omics"],
					source: "jev",
					confidence: 0.92,
					named: ["scRNA-seq"],
					text: "使用单细胞技能",
				},
			},
			metaInGroup: true,
			showActions: false,
			streaming: false,
		},
	];
}

describe("stepsFromRows — Jev & recall ordering", () => {
	it("orders Jev route first, first-turn memory/knowledge recall next, then active recall/knowledge tool steps", () => {
		const steps = stepsFromRows(sampleRecallRows());
		expect(steps.map((s) => [s.kind, s.verb, s.target])).toEqual([
			["jev", "jev", "92%"],
			["memory", "memoryRecall", "绘图口径…"],
			["knowledge", "knowledgeRecall", "[[tximport-release-vignette]] …"],
			["thinking", "thinking", "先查看记忆和知识库"],
			["memory", "memory", "单细胞质控"],
			["memory", "memoryRead", "绘图规范"],
			["memory", "memorySave", "新结论"],
			["memory", "memoryForget", "旧路径"],
			["knowledge", "knowledgeSearch", "tximport"],
			["knowledge", "knowledgeRead", "[[notes/tximport-release-vignette]]"],
		]);
		expect(steps[1]?.detail).toContain("绘图口径");
		expect(steps[2]?.detail).toContain("[[tximport-release-vignette]]");
	});

	it("marks the trailing thinking of a working group as active", () => {
		const steps = stepsFromRows([group("g1", [{ thinking: "规划中" }], true)]);
		expect(steps[0]?.status).toBe("active");
	});
});

describe("deriveRun", () => {
	it("is running with estimated progress below 1 while the segment works", () => {
		const run = deriveRun(
			segment([group("g", [{ tools: [tool("read", "{}", "done"), tool("bash", "{}", "running")] }], true)], {
				working: true,
				statusText: "正在运行分析",
			}),
		);
		expect(run.state).toBe("running");
		expect(run.headline).toBe("正在运行分析");
		expect(run.progress).toBeCloseTo((1 + 0.5) / 3);
	});

	it("is waiting with the confirmation title when the session awaits the user", () => {
		const run = deriveRun(
			segment([group("g", [{ tools: [tool("bash", "{}", "running")] }], true)], { working: true }),
			"bash: rm -rf dist",
		);
		expect(run.state).toBe("waiting");
		expect(run.headline).toBe("bash: rm -rf dist");
	});

	it("is done at 100% with delivered files as artifacts", () => {
		const deliver = tool(
			"deliver_files",
			JSON.stringify({ files: [{ path: "results/volcano.pdf", title: "火山图" }] }),
			"done",
		);
		const run = deriveRun(segment([group("g", [{ tools: [deliver] }])], { latestStage: { text: "已交付" } }));
		expect(run).toMatchObject({ state: "done", progress: 1, doneCount: 1, headline: "已交付" });
		expect(run.artifacts).toEqual([
			expect.objectContaining({ path: "results/volcano.pdf", title: "火山图" }),
		]);
	});

	it("is stopped when the user stopped the turn", () => {
		expect(deriveRun(segment([], { stopped: true })).state).toBe("stopped");
	});

	it("preserves error state when a trailing merged subagent fails after completed tools", () => {
		const failedSubagent = {
			kind: "message" as const,
			key: "sa-err",
			message: {
				kind: "subagent" as const,
				id: "sa-err",
				timestamp: 2,
				runs: [{ key: "r1", agent: "review", task: "复核", status: "error" as const, statusText: "OOM" }],
			},
			metaInGroup: false,
			showActions: false,
			streaming: false,
		};
		const model = deriveRun(segment([group("g", [{ tools: [tool("read", "{}", "done")] }]), failedSubagent]));
		expect(model.state).toBe("error");
		expect(model.subagentRuns).toHaveLength(1);
	});
});

describe("estimateProgress", () => {
	it("never reaches 1 while running and grows as steps finish", () => {
		expect(estimateProgress("running", 0, 1)).toBeCloseTo(0.25);
		expect(estimateProgress("running", 3, 1)).toBeGreaterThan(estimateProgress("running", 1, 1));
		expect(estimateProgress("running", 99, 0)).toBe(0.95);
		expect(estimateProgress("done", 0, 0)).toBe(1);
	});

	it("shows the real finished share when a run stops or fails, not a full bar", () => {
		expect(estimateProgress("stopped", 2, 0, 7)).toBeCloseTo(2 / 7);
		expect(estimateProgress("error", 1, 0, 4)).toBe(0.25);
		expect(estimateProgress("stopped", 0, 0, 0)).toBe(0);
	});
});

describe("antigravity_acp_permission display", () => {
	it("shows clear Chinese/English authorization labels instead of raw requestId UUID", () => {
		const steps = stepsFromRows([
			group("g", [
				{
					tools: [
						tool(
							"antigravity_acp_permission",
							'{"requestId":"6e7a6a2b-3884-4c98-8789-0f5a8693aa0b"}',
							"running",
						),
					],
				},
			]),
		]);
		const first = steps[0];
		expect(first?.target).toBe("Antigravity 操作授权");
		if (!first) return;
		const fakeT = ((key: string) => key) as unknown as Parameters<typeof stepTitle>[1];
		expect(stepTitle(first, fakeT, "zh")).toBe("等待 Antigravity 操作授权");
		expect(stepTitle({ ...first, status: "done" }, fakeT, "zh")).toBe("已完成 Antigravity 操作授权");
		expect(stepTitle({ ...first, status: "error" }, fakeT, "zh")).toBe("Antigravity 操作授权失败");
		expect(stepTitle(first, fakeT, "en")).toBe("Waiting for Antigravity permission");
	});
});

describe("deriveRun subagent task backfill", () => {
	it("backfills ChainNode.task from subagent tool args when tool details omit task", () => {
		const model = deriveRun(
			segment([
				group("g-sub", [
					{
						tools: [
							tool(
								"subagent",
								JSON.stringify({
									bot: "review",
									brief: "独立复核",
									task: "逐项核验差异表达结果和全部统计表",
								}),
								"done",
								{
									output: "复核通过",
									details: {
										v: 1,
										runId: "r-rev-1",
										rootRunId: "r-rev-1",
										from: "main",
										to: "review",
										depth: 1,
										round: 1,
										status: "completed",
										verdict: "pass",
										handoffId: "h-rev-1",
									},
								},
							),
						],
					},
				]),
			]),
		);
		expect(model.chain).toHaveLength(1);
		expect(model.chain?.[0]?.task).toBe("逐项核验差异表达结果和全部统计表");
		expect(model.chain?.[0]?.handoffId).toBe("h-rev-1");
	});
});

describe("deriveRun chain result output", () => {
	it("does not assign the final chain output to the first child run", () => {
		const details = {
			mode: "chain",
			runs: [
				{ runId: "analysis-1", bot: "analysis", task: "Analyze", status: "completed" },
				{ runId: "review-1", bot: "review", task: "Review", status: "completed" },
			],
		};
		const childResults: ChatRow = {
			kind: "message",
			key: "chain-results",
			message: {
				kind: "subagent",
				id: "chain-results",
				timestamp: 2,
				runs: [
					{
						key: "analysis-1",
						runId: "analysis-1",
						agent: "analysis",
						to: "analysis",
						task: "Analyze",
						status: "done",
						summary: "Analysis completed.",
					},
					{
						key: "review-1",
						runId: "review-1",
						agent: "review",
						to: "review",
						task: "Review",
						status: "done",
						summary: "Review passed.",
					},
				],
			},
			metaInGroup: false,
			showActions: false,
			streaming: false,
		};
		const model = deriveRun(
			segment([
				group("chain-call", [
					{
						tools: [
							tool(
								"subagent",
								JSON.stringify({ mode: "chain", tasks: [{ task: "Analyze" }, { task: "Review" }] }),
								"done",
								{
									output: "Review passed.",
									details,
								},
							),
						],
					},
				]),
				childResults,
			]),
		);

		expect(model.subagentOutputs).toBeUndefined();
		expect(model.subagentRuns?.map(({ summary }) => summary)).toEqual([
			"Analysis completed.",
			"Review passed.",
		]);
	});
});
