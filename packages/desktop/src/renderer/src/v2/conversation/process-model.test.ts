import type { ChatRow, ProcessSegment, UIToolCall } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { deriveRun, estimateProgress, stepKindOf, stepsFromRows } from "./process-model";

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
