// @vitest-environment jsdom
import type { HandoffRecord } from "@drone/shared";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);

vi.mock("../../api", () => ({
	getPi: () => ({
		getHandoff: vi.fn().mockResolvedValue(null),
		onHandoffChanged: vi.fn(() => () => undefined),
	}),
}));

import { HandoffReportBlock } from "../../components/bots/HandoffReport";
import { ChainTrajectorySection } from "./ChainTrajectorySection";
import { extractChainNodes, orderChainNodes } from "./chain-trajectory";
import type { ProcessStep } from "./process-model";

afterEach(() => cleanup());

const SAMPLE_STEPS: ProcessStep[] = [
	{
		id: "s1",
		kind: "bot",
		verb: "bot",
		tool: "subagent",
		target: "analysis",
		status: "done",
		detail: "",
		output: "",
		details: {
			results: [
				{
					runId: "r-root",
					from: "main",
					to: "analysis",
					round: 1,
					verdict: "pass",
					status: "completed",
					handoffId: "h-root",
					task: "完成差异表达分析",
				},
				{
					runId: "r-child",
					parentRunId: "r-root",
					from: "analysis",
					to: "review",
					round: 1,
					verdict: "issue",
					status: "completed",
					handoffId: "h-child",
					task: "独立复核结果文件",
				},
			],
		},
	},
];

const SAMPLE_HANDOFF: HandoffRecord = {
	v: 1,
	handoffId: "h-1",
	runId: "r-1",
	taskId: null,
	fromBotId: "main",
	toBotId: "analysis",
	toBotName: "独角仙",
	projectDir: "/work/rna",
	task: "差异表达分析",
	brief: {
		goal: "完成差异表达分析",
		scope: "counts.csv",
		acceptance: "产出结果表",
		verification: "螳螂复核",
		deliverables: "deg.csv",
	},
	createdAt: 1,
	updatedAt: 2,
	reminded: false,
	verdictChanged: false,
	everFlagged: false,
	history: [],
	gateRefs: [],
	report: {
		verdict: "issue",
		author: "bot",
		summary: "已完成前两步，第 3 步被缺失批次信息阻塞",
		evidence: [],
		findings: [],
		questions: [],
		dropped: [],
		droppedFindings: 0,
		submissions: 1,
		submittedAt: 2,
		steps: [
			{ n: 1, status: "done", note: "校验样本表与计数矩阵对齐" },
			{ n: 2, status: "blocked", note: "缺少批次变量列" },
		],
		stepsSummary: {
			reported: 2,
			done: 1,
			skipped: 0,
			blocked: 1,
			expected: 3,
			missingSteps: [3],
			incomplete: true,
		},
	},
};

describe("B2b chain-trajectory & HandoffReport.steps", () => {
	it("extracts parent-child chain depth from subagent details and renders indented rows", () => {
		const nodes = extractChainNodes(SAMPLE_STEPS);
		expect(nodes.map((n) => ({ id: n.runId, depth: n.depth }))).toEqual([
			{ id: "r-root", depth: 0 },
			{ id: "r-child", depth: 1 },
		]);

		render(<ChainTrajectorySection nodes={nodes} />);
		const rendered = screen.getAllByTestId("v2-chain-node");
		expect(rendered).toHaveLength(2);
		expect(rendered[0]?.getAttribute("data-depth")).toBe("0");
		expect(rendered[1]?.getAttribute("data-depth")).toBe("1");
		expect(rendered[0]?.textContent).toContain("main → analysis");
		expect(rendered[1]?.textContent).toContain("analysis → review");
		expect(screen.getAllByTestId("v2-chain-open-handoff")).toHaveLength(2);
	});

	it("renders structured handoff_report.steps and incomplete warning banner", () => {
		render(<HandoffReportBlock record={SAMPLE_HANDOFF} running={false} />);
		expect(screen.getByTestId("handoff-report-steps")).toBeTruthy();
		expect(screen.getAllByTestId("handoff-step-row")).toHaveLength(2);
		expect(screen.getByTestId("handoff-steps-incomplete").textContent).toContain("#3");
	});

	it("converges safely on cyclic parentRunId, orphan nodes, and unknown status", () => {
		const ordered = orderChainNodes([
			{ id: "a", runId: "a", parentRunId: "b", from: "main", to: "analysis", status: "done" },
			{ id: "b", runId: "b", parentRunId: "a", from: "analysis", to: "review", status: "done" },
			{
				id: "orphan",
				runId: "orphan",
				parentRunId: "missing",
				from: "main",
				to: "literature",
				status: "done",
			},
		]);
		expect(ordered.map((n) => n.runId).sort()).toEqual(["a", "b", "orphan"]);
		expect(ordered.find((n) => n.runId === "orphan")?.depth).toBe(0);
	});
});
