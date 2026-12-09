// @vitest-environment jsdom
import type { HandoffRecord } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const getHandoffMock = vi.hoisted(() => vi.fn().mockResolvedValue(null));

vi.mock("../../api", () => ({
	getPi: () => ({
		getHandoff: getHandoffMock,
		onHandoffChanged: vi.fn(() => () => undefined),
		peekSubagentMessages: vi.fn().mockResolvedValue([]),
	}),
}));

import { HandoffCard } from "../../components/bots/HandoffCard";
import { HandoffReportBlock } from "../../components/bots/HandoffReport";
import { initI18n } from "../../i18n";
import { BotChainInspectorModal } from "./BotChainInspectorModal";
import { ChainTrajectorySection } from "./ChainTrajectorySection";
import {
	extractChainNodes,
	extractTaskFromSubagentArgs,
	groupChainNodesByBot,
	orderChainNodes,
} from "./chain-trajectory";
import { type ProcessStep, summarizeSubagentOutput } from "./process-model";
import { SubagentRunsStrip } from "./SubagentRunPreview";

beforeAll(async () => {
	await initI18n();
});

afterEach(() => {
	getHandoffMock.mockResolvedValue(null);
	cleanup();
});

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
	it("groups repeated bot invocations as Bot ×N and opens the interactive round inspector modal", () => {
		const nodes = extractChainNodes(SAMPLE_STEPS);
		expect(nodes.map((n) => ({ id: n.runId, depth: n.depth }))).toEqual([
			{ id: "r-root", depth: 0 },
			{ id: "r-child", depth: 1 },
		]);

		const repeated = [
			...nodes,
			{
				id: "r-root-2",
				runId: "r-root-2",
				from: "main",
				to: "analysis",
				verdict: "pass" as const,
				status: "done" as const,
				task: "第二轮火山图与通路富集",
				output: "## 分析结论\n发现 142 个显著差异基因，已输出图件。",
				depth: 0,
			},
		];
		const groups = groupChainNodesByBot(repeated);
		expect(groups.map((g) => `${g.botId} ×${g.count}`)).toEqual(["analysis ×2", "review ×1"]);

		render(<ChainTrajectorySection nodes={repeated} />);
		const rows = screen.getAllByTestId("v2-chain-bot-row");
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain("analysis");
		expect(rows[0]?.textContent).toContain("×2");
		expect(rows[1]?.textContent).toContain("review");
		expect(rows[1]?.textContent).toContain("×1");

		fireEvent.click(rows[0] as HTMLElement);
		const modal = screen.getByTestId("v2-chain-inspector-modal");
		expect(modal).toBeTruthy();
		const closeBtn = modal.closest("dialog")?.querySelector<HTMLButtonElement>(".em-btn-primary");
		expect(closeBtn).toBeTruthy();
		expect(document.activeElement).toBe(closeBtn);
		const roundTabs = screen.getAllByTestId("v2-chain-round-tab");
		expect(roundTabs).toHaveLength(2);
		const report = screen.getByTestId("v2-chain-inspector-report");
		expect(report.querySelector("h2")?.textContent).toBe("分析结论");
		expect(report.textContent).not.toContain("## ");
		expect(report.textContent).toContain("142 个显著差异基因");

		fireEvent.click(roundTabs[0] as HTMLElement);
		expect(screen.getByTestId("v2-chain-inspector-modal").textContent).toContain("完成差异表达分析");
	});
});

describe("SubagentRunsStrip hover and click preview", () => {
	it("summarizes subagent output and shows hover preview + click expanded report in main chat", () => {
		vi.useFakeTimers();
		try {
			const output = "# 复核报告\n\n- 已核验 3 个主图与统计表一致。\n- 未发现数据泄露或公式偏差。";
			expect(summarizeSubagentOutput(output)).toBe("复核报告");

			render(
				<SubagentRunsStrip
					runs={[
						{
							key: "run-1",
							runId: "run-1",
							agent: "review",
							from: "main",
							to: "review",
							task: "复核主图和统计表",
							status: "done",
							verdict: "pass",
						},
					]}
					outputs={{ "run-1": output }}
				/>,
			);
			const row = screen.getByTestId("subagent-run-row");
			expect(row.textContent).toContain("main → review");
			expect(row.textContent).toContain("复核报告");

			fireEvent.mouseEnter(row);
			act(() => {
				vi.advanceTimersByTime(200);
			});
			const hoverCard = screen.getByTestId("subagent-hover-preview");
			expect(hoverCard.textContent).toContain("复核主图和统计表");
			expect(hoverCard.textContent).toContain("已核验 3 个主图与统计表一致");

			fireEvent.keyDown(window, { key: "Escape" });
			expect(screen.queryByTestId("subagent-hover-preview")).toBeNull();

			fireEvent.click(row);
			const expanded = screen.getByTestId("subagent-expanded-report");
			expect(expanded.querySelector("h1")?.textContent).toBe("复核报告");
			expect(expanded.textContent).not.toContain("# 复核报告");
			expect(expanded.textContent).toContain("未发现数据泄露或公式偏差");
		} finally {
			vi.useRealTimers();
		}
	});

	it("clears pending hover delay timers cleanly on unmount", () => {
		vi.useFakeTimers();
		try {
			const { unmount } = render(
				<SubagentRunsStrip
					runs={[
						{
							key: "run-unmount",
							runId: "run-unmount",
							agent: "analysis",
							from: "main",
							to: "analysis",
							status: "done",
						},
					]}
					outputs={{ "run-unmount": "结果摘要" }}
				/>,
			);
			fireEvent.mouseEnter(screen.getByTestId("subagent-run-row"));
			unmount();
			expect(() => {
				act(() => {
					vi.advanceTimersByTime(500);
				});
			}).not.toThrow();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("HandoffReport & cyclic chain ordering", () => {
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

describe("T917 subagent task backfill & HandoffCard brief skipping", () => {
	it("backfills ChainNode.task from subagent args (task / brief / brief.goal / tasks[i]) when details omit task", () => {
		expect(extractTaskFromSubagentArgs('{"bot":"review","task":"核对全部图表与统计表"}')).toBe(
			"核对全部图表与统计表",
		);
		expect(extractTaskFromSubagentArgs('{"bot":"review","brief":"简报字符串任务"}')).toBe("简报字符串任务");
		expect(extractTaskFromSubagentArgs('{"bot":"review","brief":{"goal":"对象目标任务"}}')).toBe(
			"对象目标任务",
		);
		expect(
			extractTaskFromSubagentArgs(
				'{"tasks":[{"agent":"analysis","task":"任务一"},{"agent":"review","brief":{"goal":"任务二"}}]}',
				1,
			),
		).toBe("任务二");

		const nodes = extractChainNodes([
			{
				id: "s-review",
				kind: "bot",
				verb: "bot",
				tool: "subagent",
				target: "review",
				status: "done",
				detail: JSON.stringify({
					bot: "review",
					brief: "复核简报",
					task: "请逐项核验结果目录中的 4 份文件是否一致",
				}),
				output: "复核通过",
				details: {
					v: 1,
					runId: "r-review-1",
					rootRunId: "r-review-1",
					from: "main",
					to: "review",
					depth: 1,
					round: 1,
					status: "completed",
					verdict: "pass",
					handoffId: "h-review-1",
				},
			},
		]);
		expect(nodes).toHaveLength(1);
		expect(nodes[0]?.task).toBe("请逐项核验结果目录中的 4 份文件是否一致");
	});
});

describe("T917 HandoffCard & BotChainInspectorModal fallbacks", () => {
	it("skips empty brief sections in HandoffCard when only goal is present", () => {
		const minimal: HandoffRecord = {
			...SAMPLE_HANDOFF,
			brief: {
				goal: "仅包含核心目标的任务书",
				scope: "",
				acceptance: "",
				verification: "",
				deliverables: "",
			},
		};
		const { container } = render(
			<HandoffCard handoff={{ state: "ready", record: minimal }} running={false} />,
		);
		expect(container.querySelectorAll("dl > div")).toHaveLength(1);
		expect(container.textContent).toContain("仅包含核心目标的任务书");
	});

	it("falls back to handoff task in BotChainInspectorModal when node.task is missing", async () => {
		getHandoffMock.mockResolvedValueOnce({
			...SAMPLE_HANDOFF,
			handoffId: "h-fallback",
			task: "从交接记录回退的派发任务说明",
		});
		const node = {
			id: "r-fb",
			runId: "r-fb",
			from: "main",
			to: "review",
			status: "done" as const,
			verdict: "pass" as const,
			handoffId: "h-fallback",
			depth: 0,
		};
		render(
			<BotChainInspectorModal
				groups={[{ botId: "review", count: 1, latest: node, nodes: [node] }]}
				initialBotId="review"
				onClose={() => undefined}
			/>,
		);
		expect(await screen.findByText("从交接记录回退的派发任务说明")).toBeTruthy();
	});
});
