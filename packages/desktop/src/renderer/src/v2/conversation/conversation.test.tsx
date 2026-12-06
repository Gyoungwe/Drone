// @vitest-environment jsdom

import { emptyTranscript } from "@drone/shared";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plantScale } from "../../components/shell/splash/scene";
import { translate, useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { type SessionEntry, useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { contextBreakdownFixture } from "./fixtures/context-breakdown";
import { useHostPromptStore } from "./host-prompt";
import { ProcessBlock } from "./ProcessBlock";
import type { ProcessStep, RunModel } from "./process-model";
import { nextLead, nextMaturity } from "./SessionMeadow";
import { SidePane } from "./SidePane";
import { SyncPanel } from "./SyncPanel";
import { meadowLabels, stepStatusText, stepTitle, streamTicks } from "./step-text";
import { useWaitingTitle } from "./use-conversation-run";

vi.stubGlobal("React", React);
vi.mock("../../components/diff/ResourceSidebar", () => ({
	ResourceSidebar: ({
		target,
		confirmTrash,
		hideHeaderTitle,
	}: {
		target: { href: string };
		confirmTrash?: { name: string };
		hideHeaderTitle?: boolean;
	}) => (
		<div
			data-testid="resource-reader"
			data-confirm={confirmTrash?.name}
			data-hide-header={hideHeaderTitle ? "true" : "false"}
		>
			{target.href}
		</div>
	),
}));
const t = ((key: string, vars?: Record<string, unknown>) =>
	translate("zh", key as never, vars as never)) as Parameters<typeof meadowLabels>[1];

const step = (id: string, over: Partial<ProcessStep> = {}): ProcessStep => ({
	id,
	kind: "tool",
	verb: "read",
	tool: "read",
	target: `${id}.md`,
	status: "done",
	detail: `{"path":"${id}.md"}`,
	output: "ok",
	...over,
});

const run = (over: Partial<RunModel> = {}): RunModel => ({
	steps: [step("a"), step("b", { verb: "bash", tool: "bash", status: "active", target: "Rscript run.R" })],
	state: "running",
	progress: 0.5,
	doneCount: 1,
	headline: "正在运行分析",
	artifacts: [],
	...over,
});

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	// jsdom 没有画布：流光 / 草坪拿不到 2d 上下文时不绘制
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
	// jsdom 没有 scrollIntoView：边栏跟随滚动只需不报错
	Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("SessionMeadow growth", () => {
	it("grows toward the run's progress, pauses while waiting, regrows on a new turn and blooms when done", () => {
		expect(nextLead(0.2, 0.6, "running")).toBeGreaterThan(0.2);
		expect(nextLead(0.2, 0.6, "running")).toBeLessThan(0.6);
		expect(nextLead(0.4, 0.9, "waiting")).toBe(0.4);
		expect(nextLead(0.9, 0.1, "running")).toBe(0.1);
		expect(nextLead(0.5, 1, "done")).toBeGreaterThan(0.5);
	});
});

describe("plant maturity", () => {
	it("starts small while running, holds while waiting, and grows to full size once the turn is done", () => {
		expect(nextMaturity(0.35, 0, "running")).toBeCloseTo(0.35);
		expect(nextMaturity(0.35, 0.9, "running")).toBeCloseTo(0.755);
		expect(nextMaturity(0.6, 0.9, "waiting")).toBe(0.6);
		const grown = nextMaturity(0.6, 1, "done");
		expect(grown).toBeGreaterThan(0.6);
		expect(nextMaturity(0.996, 1, "done")).toBe(1);
	});

	it("scales plants from half size to full size; the splash (no maturity) stays full size", () => {
		expect(plantScale({ maturity: 0 })).toBe(0.5);
		expect(plantScale({ maturity: 1 })).toBe(1);
		expect(plantScale({})).toBe(1);
	});
});

describe("step text", () => {
	it("shows duration when finished and state words otherwise", () => {
		expect(stepStatusText(step("a", { startedAt: 0, endedAt: 1234 }), "done", t)).toBe("1.2s");
		expect(stepStatusText(step("a", { startedAt: 5, endedAt: 5 }), "done", t)).toBe("");
		expect(stepStatusText(step("a", { status: "active" }), "running", t)).toBe("进行中");
		expect(stepStatusText(step("a", { status: "active" }), "waiting", t)).toBe("等你定");
		expect(stepStatusText(step("a", { status: "error" }), "error", t)).toBe("出错");
		expect(stepTitle(step("a", { status: "error" }), t)).toBe("工具调用失败");
	});

	it("puts ticks on the progress scale and warns the active step while waiting", () => {
		expect(streamTicks(run({ state: "waiting" }))).toEqual([
			{ at: 1 / 3, done: true, warn: false },
			{ at: 2 / 3, done: false, warn: true },
		]);
	});

	it("narrates the meadow with real steps once there are four, defaults before that", () => {
		expect(meadowLabels(null, t)[0]).toEqual({ pending: "正在检索资料", done: "资料已找齐" });
		const four = run({ steps: ["a", "b", "c", "d"].map((id) => step(id, { verb: "bash" })) });
		expect(meadowLabels(four, t)[3]).toEqual({ pending: "正在运行命令", done: "命令已完成" });
		const failing = run({ steps: ["a", "b", "c", "d"].map((id) => step(id, { status: "error" })) });
		const halted = run({ state: "stopped", steps: ["a", "b", "c", "d"].map((id) => step(id)) });
		expect(meadowLabels(halted, t)[2]).toEqual({ pending: "已读取", done: "已读取" });
		expect(meadowLabels(failing, t)[1]).toEqual({
			pending: "工具调用失败",
			done: "工具调用失败",
			failed: true,
		});
	});
});

describe("V2 ProcessBlock", () => {
	it("shows headline (no percentage) and the step timeline with pending/done titles while running", () => {
		render(<ProcessBlock run={run()} />);
		const block = screen.getByTestId("v2-process-block");
		expect(block.textContent).toContain("正在运行分析");
		expect(block.textContent).not.toContain("%");
		expect(screen.getByTestId("v2-horizon-stream")).toBeTruthy();
		const steps = screen.getAllByTestId("v2-process-step");
		expect(steps.map((s) => s.dataset.status)).toEqual(["done", "active"]);
		expect(steps[0]?.textContent).toContain("已读取");
		expect(steps[1]?.textContent).toContain("正在运行命令");
	});

	it("points to the confirmation card while waiting; once done folds the timeline and drops the stream line", () => {
		const { rerender } = render(<ProcessBlock run={run({ state: "waiting" })} />);
		expect(screen.getByText("确认卡在下方输入框处")).toBeTruthy();
		expect(screen.queryByTestId("v2-horizon-stream")).toBeNull();
		rerender(<ProcessBlock run={run({ state: "done", progress: 1, headline: undefined })} />);
		expect(screen.queryAllByTestId("v2-process-step")).toHaveLength(0);
		expect(screen.queryByTestId("v2-horizon-stream")).toBeNull();
		const block = screen.getByTestId("v2-process-block");
		expect(block.textContent).toContain("本轮已完成");
		expect(block.textContent).not.toContain("%");
		expect(block.querySelector(".v2-progress-rail")).toBeNull();
	});

	it("expands a step's arguments and output, and asks the panel to inspect it", () => {
		const onInspect = vi.fn();
		render(<ProcessBlock run={run()} onInspect={onInspect} />);
		fireEvent.click(screen.getAllByRole("button", { expanded: false })[0] as HTMLElement);
		fireEvent.click(screen.getByRole("button", { name: "在边栏展开" }));
		expect(onInspect).toHaveBeenCalledWith("a");
	});

	it("renders unified turn subagent runs inside the single process block with V2 insect avatars", () => {
		render(
			<ProcessBlock
				run={run({
					state: "done",
					progress: 1,
					headline: undefined,
					subagentRuns: [
						{ key: "r1", agent: "review", from: "main", to: "review", task: "独立复核", status: "done" },
					],
				})}
			/>,
		);
		expect(screen.getAllByTestId("v2-process-block")).toHaveLength(1);
		expect(screen.getByTestId("subagent-run-row").textContent).toContain("main → review");
		expect(screen.getByTestId("bot-avatar")).toBeTruthy();
	});
});

describe("V2 SyncPanel (unified single column: Task + Files + Context)", () => {
	const host = () => ({
		onEvent: vi.fn(() => () => undefined),
		getContextBreakdown: vi.fn(async () => contextBreakdownFixture()),
	});
	const seed = (over: Partial<SessionEntry> = {}) =>
		useTranscriptStore.setState({
			bySession: { s1: { ...emptyTranscript(), pendingPermissions: [], ...over } },
		});
	beforeEach(() => {
		useSessionsStore.setState({ activeSessionId: "s1", cwd: "/work/Bre基因家族分析" });
		vi.stubGlobal("pi", host());
		seed();
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.stubGlobal("React", React);
	});

	it("renders Task checklist, deliverables, folders and context in one column without execution trace", async () => {
		seed({
			todos: [
				{ content: "复核候选", status: "completed" },
				{ content: "跑 MEME/FEL", status: "in_progress" },
				{ content: "汇总结果", status: "pending" },
			],
		});
		const doneRun = run({
			state: "done",
			progress: 1,
			doneCount: 2,
			artifacts: [{ stepId: "b", path: "results/summary.md", title: "分析摘要" }],
		});
		render(<SyncPanel run={doneRun} />);
		const rows = within(screen.getByTestId("v2-progress-todos")).getAllByRole("listitem");
		expect(rows.map((row) => row.className)).toEqual([
			"v2-prog-row is-done",
			"v2-prog-row is-active",
			"v2-prog-row is-pending",
		]);
		expect(rows[2]?.textContent).toBe("3汇总结果");
		expect(screen.getByTestId("v2-task-summary").querySelector(".v2-task-bar")).toBeNull();
		expect(screen.getByTestId("v2-task-summary").textContent).toContain("1/3");
		// No execution trace steps or filtered system events fold
		expect(screen.queryByTestId("v2-pane-progress")).toBeNull();
		expect(screen.queryByTestId("v2-sync-step")).toBeNull();
		expect(screen.queryByTestId("v2-pane-filtered")).toBeNull();
		// Deliverables are merged into working folders without a duplicate artifacts fold
		expect(screen.queryByTestId("v2-pane-artifacts")).toBeNull();
		expect(screen.getByTestId("v2-pane-folders").textContent).toContain("分析摘要");
		expect(screen.getByTestId("v2-pane-folders-count").textContent).toContain("1");
		const context = within(screen.getByTestId("v2-pane-context"));
		expect(await context.findByText("说明文件")).toBeTruthy();
		expect(context.getByText("记忆模块")).toBeTruthy();
	});

	it("shows a quiet empty state when no tasks exist and keeps instruction files out of folders", async () => {
		render(<SyncPanel run={run({ state: "done" })} />);
		expect(screen.getByTestId("v2-task-empty").textContent).toBe("暂无待办任务");
		const folders = within(screen.getByTestId("v2-pane-folders"));
		expect(folders.getByText("本会话还没有交付文件")).toBeTruthy();
		expect(folders.queryByText("项目说明")).toBeNull();
		const contextEl = screen.getByTestId("v2-pane-context") as HTMLDetailsElement;
		const context = within(contextEl);
		expect(await context.findByText("说明文件")).toBeTruthy();
		expect(contextEl.open).toBe(true);
		fireEvent.click(contextEl.querySelector("summary") as HTMLElement);
		expect(contextEl.open).toBe(false);
	});
});

describe("V2 SidePane (headerless unified sidebar + single-line preview header)", () => {
	const props = {
		run: run(),
		onClose: vi.fn(),
	};
	beforeEach(() =>
		vi.stubGlobal("pi", {
			onEvent: vi.fn(() => () => undefined),
			getContextBreakdown: vi.fn(async () => contextBreakdownFixture()),
		}),
	);
	afterEach(() => {
		useUiStore.setState({ resourcePreview: null });
		vi.unstubAllGlobals();
		vi.stubGlobal("React", React);
	});

	it("has no tab bar in default mode and shows single-line title + back button when preview opens", () => {
		render(<SidePane {...props} />);
		expect(screen.getByTestId("v2-sync-panel")).toBeTruthy();
		expect(screen.queryByRole("tablist")).toBeNull();
		expect(screen.queryByRole("tab")).toBeNull();
		expect(screen.queryByTestId("v2-preview-header")).toBeNull();

		act(() =>
			useUiStore.getState().openResourcePreview({
				href: "results/very_long_phylogenetic_analysis_report_2026_final_v3.pdf",
				label: "very_long_phylogenetic_analysis_report_2026_final_v3.pdf",
			}),
		);
		expect(screen.getByTestId("v2-preview").textContent).toContain(
			"results/very_long_phylogenetic_analysis_report_2026_final_v3.pdf",
		);
		expect(screen.getByTestId("resource-reader").dataset.confirm).toBe("askTrashConfirm");
		expect(screen.getByTestId("resource-reader").dataset.hideHeader).toBe("true");
		expect(screen.getByTestId("v2-preview-title").textContent).toBe(
			"very_long_phylogenetic_analysis_report_2026_final_v3.pdf",
		);

		fireEvent.click(screen.getByTestId("v2-preview-back"));
		expect(useUiStore.getState().resourcePreview).toBeNull();
		expect(screen.getByTestId("v2-sync-panel")).toBeTruthy();
	});

	it("returns to unified sidebar on back; toggle button hides the whole pane", () => {
		act(() => useUiStore.getState().openResourcePreview({ href: "https://example.org", label: "论文" }));
		render(<SidePane {...props} />);
		fireEvent.click(screen.getByTestId("v2-preview-back"));
		expect(useUiStore.getState().resourcePreview).toBeNull();
		expect(screen.getByTestId("v2-sync-panel")).toBeTruthy();
		const toggle = screen.getByRole("button", { name: "收起边栏" });
		expect(toggle.className).toContain("workbench-nav-collapse");
		fireEvent.click(toggle);
		expect(props.onClose).toHaveBeenCalledOnce();
	});
});

describe("T804a session switch clears resourcePreview", () => {
	afterEach(() => {
		useUiStore.setState({ resourcePreview: null });
		vi.unstubAllGlobals();
		vi.stubGlobal("React", React);
	});

	it("clears resourcePreview when switching sessions or creating a draft session", () => {
		vi.stubGlobal("pi", {
			onEvent: vi.fn(() => () => undefined),
			getContextBreakdown: vi.fn(async () => contextBreakdownFixture()),
			saveTabs: vi.fn(async () => undefined),
			ensureProjectTrust: vi.fn(async () => true),
		});
		useSessionsStore.setState({
			cwd: "/work/demo",
			activeSessionId: "s1",
			sessions: [
				{
					sessionId: "s1",
					cwd: "/work/demo",
					model: null,
					thinkingLevel: "medium",
					active: true,
					messageCount: 1,
					createdAt: 1,
					modifiedAt: 1,
				},
				{
					sessionId: "s2",
					cwd: "/work/demo",
					model: null,
					thinkingLevel: "medium",
					active: false,
					messageCount: 1,
					createdAt: 2,
					modifiedAt: 2,
				},
			],
		});
		useUiStore.getState().openResourcePreview({ href: "results/a.md", label: "a.md" });
		expect(useUiStore.getState().resourcePreview?.href).toBe("results/a.md");

		useSessionsStore.getState().switchSession("s2");
		expect(useUiStore.getState().resourcePreview).toBeNull();

		useUiStore.getState().openResourcePreview({ href: "results/b.md", label: "b.md" });
		useSessionsStore.getState().createDraftSession("/work/demo");
		expect(useUiStore.getState().resourcePreview).toBeNull();
	});
});

describe("system authorization dialog (kept native, shown as waiting)", () => {
	afterEach(() => useHostPromptStore.setState({ open: false, title: "" }));

	it("makes the waiting title the dialog's question while it is open", () => {
		const { result, rerender } = renderHook(() => useWaitingTitle("s1"));
		expect(result.current).toBeUndefined();
		act(() => useHostPromptStore.setState({ open: true, title: "开始执行这个任务？" }));
		rerender();
		expect(result.current).toBe("开始执行这个任务？");
	});

	it("points the process block at the system dialog instead of the confirmation card", () => {
		useHostPromptStore.setState({ open: true, title: "开始执行这个任务？" });
		render(<ProcessBlock run={run({ state: "waiting" })} />);
		expect(screen.getByText("请在系统对话框中确认")).toBeTruthy();
	});

	it("shows failed subagent statusText in DecisionStrip when no tool step failed", () => {
		render(
			<ProcessBlock
				run={run({
					state: "error",
					steps: [step("s1", { status: "done" })],
					subagentRuns: [{ key: "r1", agent: "review", task: "复核", status: "error", statusText: "OOM" }],
				})}
			/>,
		);
		expect(screen.getByTestId("v2-decision-strip").textContent).toContain("OOM");
	});
});
