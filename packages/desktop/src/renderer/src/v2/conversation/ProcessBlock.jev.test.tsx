// @vitest-environment jsdom
import {
	buildChatRows,
	type ChatRow,
	emptyTranscript,
	groupProcessRows,
	type ProcessSegment,
	type RouteHint,
	type SubagentRunUi,
} from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageItem } from "../../components/chat/MessageItem";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useJevSettingsFocus } from "../settings/jev-focus-store";
import { ProcessBlock } from "./ProcessBlock";
import { deriveRun } from "./process-model";

const jevRoute: RouteHint = {
	domains: ["single-cell-omics", "unknown-custom-domain"],
	source: "jev",
	confidence: 0.84,
	named: [],
	text: "本轮按单细胞与转录组子域解锁相关技能，建议结合分析专科角色排查批次效应。",
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({ open: false, category: "appearance" });
	useJevSettingsFocus.setState({ pendingSeq: 0 });
});

afterEach(() => {
	cleanup();
});

describe("ProcessBlock — Jev route integration", () => {
	it("no longer renders a standalone card in MessageItem; routes into ProcessBlock row 1 with expandable detail & settings action", () => {
		const openWithSpy = vi.spyOn(useSettingsStore.getState(), "openWith").mockImplementation(() => undefined);
		const msg = {
			kind: "assistant" as const,
			id: "route-hint-1",
			text: "",
			thinking: "",
			tools: [],
			timestamp: 1,
			route: { ...jevRoute, named: ["scRNA-seq"] },
		};
		const { unmount } = render(<MessageItem message={msg} />);
		expect(screen.queryByTestId("v2-jev-route-note")).toBeNull();
		unmount();

		const grouped = groupProcessRows(
			buildChatRows({ ...emptyTranscript(), messages: [msg], agentActive: true }, "s1", 10),
		);
		const seg = grouped.find((r): r is ProcessSegment => r.kind === "process");
		expect(seg).toBeTruthy();
		if (!seg) return;
		const derived = deriveRun({ ...seg, working: true });
		render(<ProcessBlock run={derived} />);

		expect(screen.queryByTestId("v2-jev-route-note")).toBeNull();
		const steps = screen.getAllByTestId("v2-process-step");
		expect(steps[0]?.dataset.kind).toBe("jev");
		expect(steps[0]?.textContent).toContain("Jev");
		expect(steps[0]?.textContent).toContain("路由至「单细胞与转录组 · unknown-custom-domain」");
		expect(steps[0]?.textContent).toContain("推荐 scRNA-seq 技能");
		expect(steps[0]?.textContent).toContain("84%");

		fireEvent.click(steps[0]?.querySelector("button.v2-step-head") as HTMLElement);
		expect(screen.getByTestId("v2-jev-step-detail").textContent).toContain("批次效应");
		fireEvent.click(screen.getByTestId("v2-jev-step-settings-btn"));
		expect(useJevSettingsFocus.getState().pendingSeq).toBe(1);
		expect(openWithSpy).toHaveBeenCalledWith("models");
		openWithSpy.mockRestore();
	});
});

const duplicateHistoryRun: SubagentRunUi = {
	key: "failed-review",
	runId: "t920b-review-history-failure",
	agent: "review",
	from: "main",
	to: "review",
	status: "error",
	statusText: "Historical review failed",
};
const projectionRuns: SubagentRunUi[] = [
	duplicateHistoryRun,
	{
		key: "active-analysis",
		runId: "parallel-analysis-active",
		agent: "analysis",
		from: "main",
		to: "analysis",
		status: "running",
		stepCount: 2,
		startedAt: Date.now() - 20_000,
		lastActivityAt: new Date().toISOString(),
	},
	{
		key: "active-review",
		runId: "parallel-review-active",
		agent: "review",
		from: "main",
		to: "review",
		status: "running",
		stepCount: 1,
		startedAt: Date.now() - 400_000,
		lastActivityAt: new Date(Date.now() - 360_000).toISOString(),
	},
	{
		key: "done-analysis",
		runId: "analysis-done",
		agent: "analysis",
		from: "main",
		to: "analysis",
		status: "done",
		stepCount: 4,
		summary: "Analysis complete",
	},
	{
		key: "done-review",
		runId: "review-done",
		agent: "review",
		from: "main",
		to: "review",
		status: "done",
		verdict: "pass",
		summary: "Review passed",
	},
];

function duplicateSubagentRows(): ChatRow[] {
	return [
		{
			kind: "metaGroup",
			key: "process-meta",
			items: [],
			working: true,
			endImmediately: false,
			subagentCount: projectionRuns.length,
		},
		{ kind: "streamingSubagents", key: "process-runs", runs: projectionRuns },
		{
			kind: "turnDiff",
			key: "process-boundary",
			running: false,
			afterMetaGroup: true,
			entering: false,
		},
		{
			kind: "message",
			key: "historical-failure-message",
			message: { kind: "subagent", id: "history-failure", timestamp: 1, runs: [duplicateHistoryRun] },
			metaInGroup: false,
			showActions: false,
			streaming: false,
		},
	];
}

it("renders one dispatch card per unique run id across process and historical message rows", () => {
	const grouped = groupProcessRows(duplicateSubagentRows());
	render(
		grouped.map((row) =>
			row.kind === "process" ? (
				<ProcessBlock key={row.key} run={deriveRun(row)} />
			) : row.kind === "message" ? (
				<MessageItem key={row.key} message={row.message} />
			) : null,
		),
	);
	const cards = screen.getAllByTestId("subagent-dispatch-card");
	const runIds = cards.map((card) => card.getAttribute("data-subagent-run-id"));
	expect(cards).toHaveLength(5);
	expect(new Set(runIds).size).toBe(5);
	expect(runIds).toContain("t920b-review-history-failure");
});

describe("ProcessBlock — first-turn recall & live agent steps", () => {
	it("renders first-turn memory/knowledge recall and live agent recall/knowledge steps inside ProcessBlock", () => {
		const grouped = groupProcessRows(
			buildChatRows(
				{
					...emptyTranscript(),
					agentActive: true,
					messages: [
						{
							kind: "assistant",
							id: "jev-1",
							text: "",
							thinking: "",
							tools: [],
							timestamp: 1,
							route: { ...jevRoute, domains: ["single-cell-omics"], named: ["scRNA-seq"] },
						},
						{
							kind: "assistant",
							id: "rec-1",
							text: "",
							thinking: "",
							tools: [],
							timestamp: 2,
							contextRecall: {
								durableCount: 7,
								observationCount: 2,
								knowledgeCount: 2,
								memoryTitles: ["绘图口径", "修改 plot.R"],
								knowledgeItems: [{ path: "tximport-release-vignette", title: "tximport 指南" }],
							},
						},
						{
							kind: "assistant",
							id: "work-1",
							text: "",
							thinking: "",
							tools: [
								{
									key: "t1",
									id: "t1",
									name: "knowledge_read",
									args: '{"path":"tximport-release-vignette"}',
									output: "",
									state: "running",
								},
							],
							timestamp: 3,
						},
					],
				},
				"s1",
				10,
			),
		);
		const seg = grouped.find((r): r is ProcessSegment => r.kind === "process");
		expect(seg).toBeTruthy();
		if (!seg) return;
		render(<ProcessBlock run={deriveRun({ ...seg, working: true })} />);
		const steps = screen.getAllByTestId("v2-process-step");
		expect(steps.map((el) => el.dataset.kind)).toEqual(["jev", "memory", "knowledge", "knowledge"]);
		expect(steps[0]?.textContent).toContain("路由至「单细胞与转录组」 · 推荐 scRNA-seq 技能");
		expect(steps[1]?.textContent).toContain("已召回 9 条记忆（项目 7 · 观察 2）");
		expect(steps[2]?.textContent).toContain("关联 2 篇知识库笔记");
		expect(steps[3]?.textContent).toContain("正在精读知识库笔记");
		expect(steps[3]?.textContent).toContain("[[tximport-release-vignette]]");

		fireEvent.click(steps[1]?.querySelector("button.v2-step-head") as HTMLElement);
		expect(steps[1]?.textContent).toContain("• 绘图口径");
		fireEvent.click(steps[2]?.querySelector("button.v2-step-head") as HTMLElement);
		expect(steps[2]?.textContent).toContain("[[tximport-release-vignette]] tximport 指南");
	});
});

describe("ProcessBlock — local Laya route & recallGate/recallRerank", () => {
	it("shows Laya badge for local engine route and renders recallGate + recallRerank summary and expandable MetaTags", () => {
		const messages = [
			{
				kind: "assistant" as const,
				id: "laya-route-1",
				text: "",
				thinking: "",
				tools: [],
				timestamp: 1,
				route: { ...jevRoute, engine: "laya-local" as const, domains: ["genomics"], confidence: 0.91 },
			},
			{
				kind: "assistant" as const,
				id: "laya-rec-1",
				text: "",
				thinking: "",
				tools: [],
				timestamp: 2,
				contextRecall: {
					durableCount: 0,
					observationCount: 0,
					knowledgeCount: 1,
					memoryTitles: [],
					knowledgeItems: [],
					engine: "laya-local" as const,
					recallGate: {
						needVault: true,
						needSessionRecall: false,
						needTemporal: false,
						confidences: { needVault: 0.93, needSessionRecall: 0.12, needTemporal: 0.08 },
					},
					recallRerank: {
						totalCandidates: 3,
						keptCount: 1,
						topScore: 0.87,
						titles: ["Lin2026-LiverAtlas.md"],
					},
				},
			},
		];
		const grouped = groupProcessRows(
			buildChatRows({ ...emptyTranscript(), agentActive: true, messages }, "s1", 10),
		);
		const seg = grouped.find((r): r is ProcessSegment => r.kind === "process");
		expect(seg).toBeTruthy();
		if (!seg) return;
		render(<ProcessBlock run={deriveRun({ ...seg, working: true })} />);

		const steps = screen.getAllByTestId("v2-process-step");
		expect(steps[0]?.textContent).toContain("Laya");
		expect(steps[0]?.textContent).not.toContain("Jev");
		expect(steps[0]?.textContent).toContain("基因组与序列进化");
		expect(steps[0]?.textContent).toContain("91%");

		expect(steps[1]?.textContent).toContain("Laya · 召回门控 · 知识库 93% · 精排保留 1/3 篇");
		fireEvent.click(steps[1]?.querySelector("button.v2-step-head") as HTMLElement);
		const detail = screen.getByTestId("v2-recall-step-detail");
		expect(detail.textContent).toContain("知识库 · 开启 93%");
		expect(detail.textContent).toContain("历史会话 · 关闭 12%");
		expect(detail.textContent).toContain("近期结论 · 关闭 8%");
		expect(detail.textContent).toContain("最高分 0.87");
		expect(screen.getByTestId("v2-recall-rerank-titles").textContent).toContain("Lin2026-LiverAtlas.md");
	});
});

const RECALL_FALLBACK_MESSAGES = [
	{
		kind: "assistant" as const,
		id: "laya-fallback-1",
		text: "",
		thinking: "",
		tools: [],
		timestamp: 1,
		contextRecall: {
			durableCount: 0,
			observationCount: 0,
			knowledgeCount: 0,
			memoryTitles: [],
			knowledgeItems: [],
			engine: "laya-local" as const,
			recallGate: {
				needVault: false,
				needSessionRecall: false,
				needTemporal: false,
				confidences: { needVault: 0.62, needSessionRecall: 0.51, needTemporal: 0.44 },
				fallbackReason: "low-confidence",
			},
			recallRerank: { totalCandidates: 4, keptCount: 4, fallbackReason: "timeout" },
		},
	},
];

describe("ProcessBlock — recallGate/recallRerank fallback localization", () => {
	it("localizes fallback reasons in zh/en and avoids misleading off-percentage on fallback", () => {
		const grouped = groupProcessRows(
			buildChatRows(
				{ ...emptyTranscript(), agentActive: true, messages: RECALL_FALLBACK_MESSAGES },
				"s1",
				10,
			),
		);
		const seg = grouped.find((r): r is ProcessSegment => r.kind === "process");
		expect(seg).toBeTruthy();
		if (!seg) return;
		const run = deriveRun({ ...seg, working: true });
		const { rerender } = render(<ProcessBlock run={run} />);

		const step = screen.getByTestId("v2-process-step");
		expect(step.textContent).toContain("门控回退（置信度不足）");
		expect(step.textContent).toContain("精排回退（请求超时）");
		fireEvent.click(step.querySelector("button.v2-step-head") as HTMLElement);
		const detail = screen.getByTestId("v2-recall-step-detail");
		expect(detail.textContent).toContain("知识库 · 默认关闭 / 原始 62%");
		expect(detail.textContent).not.toContain("知识库 · 关闭 62%");
		expect(detail.textContent).toContain("门控回退（置信度不足）");
		expect(detail.textContent).toContain("精排回退（请求超时）");

		useI18nStore.setState({ language: "en" });
		rerender(<ProcessBlock run={run} />);
		expect(step.textContent).toContain("Gate fallback (low confidence)");
		expect(step.textContent).toContain("Rerank fallback (timed out)");
		expect(detail.textContent).toContain("Vault · Default off / raw 62%");
		expect(detail.textContent).not.toContain("Vault · Off 62%");
	});

	it("keeps a completed stage neutral inside an active turn and makes its full title row a toggle", () => {
		const run = { steps: [], state: "done" as const, progress: 1, doneCount: 3, artifacts: [] };
		render(<ProcessBlock run={run} turnActive />);
		const toggle = screen.getByRole("button", { name: /已完成步骤/u });
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(screen.getByText("已完成步骤 · 3 步")).toBeTruthy();
		expect(document.querySelector(".v2-run-dot")?.className).toContain("is-stopped");
		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(toggle.querySelector(".v2-process-caret")?.textContent).toBe("▾");
	});
});
