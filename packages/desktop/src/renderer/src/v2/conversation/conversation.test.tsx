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
	}: {
		target: { href: string };
		confirmTrash?: { name: string };
	}) => (
		<div data-testid="resource-reader" data-confirm={confirmTrash?.name}>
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
	it("shows headline, percentage and the step timeline with pending/done titles while running", () => {
		render(<ProcessBlock run={run()} />);
		const block = screen.getByTestId("v2-process-block");
		expect(block.textContent).toContain("正在运行分析");
		expect(block.textContent).toContain("50%");
		const steps = screen.getAllByTestId("v2-process-step");
		expect(steps.map((s) => s.dataset.status)).toEqual(["done", "active"]);
		expect(steps[0]?.textContent).toContain("已读取");
		expect(steps[1]?.textContent).toContain("正在运行命令");
	});

	it("points to the confirmation card while waiting; once done folds the timeline and drops the stream line", () => {
		const { rerender } = render(<ProcessBlock run={run({ state: "waiting" })} />);
		expect(screen.getByText("确认卡在下方输入框处")).toBeTruthy();
		expect(screen.getByTestId("v2-horizon-stream")).toBeTruthy();
		rerender(<ProcessBlock run={run({ state: "done", progress: 1, headline: undefined })} />);
		expect(screen.queryAllByTestId("v2-process-step")).toHaveLength(0);
		expect(screen.queryByTestId("v2-horizon-stream")).toBeNull();
		expect(screen.getByTestId("v2-process-block").textContent).toContain("本轮已完成");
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

describe("V2 SyncPanel", () => {
	const props = {
		focusedStepId: null,
		autoSync: true,
		onToggleAutoSync: vi.fn(),
		onFocusStep: vi.fn(),
		onToggleStep: vi.fn(),
	};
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

	it("lists the task list as progress with done / in-progress / pending marks", () => {
		seed({
			todos: [
				{ content: "复核候选", status: "completed" },
				{ content: "跑 MEME/FEL", status: "in_progress" },
				{ content: "汇总结果", status: "pending" },
			],
		});
		render(<SyncPanel {...props} run={run()} />);
		const rows = within(screen.getByTestId("v2-progress-todos")).getAllByRole("listitem");
		expect(rows.map((row) => row.className)).toEqual([
			"v2-prog-row is-done",
			"v2-prog-row is-active",
			"v2-prog-row is-pending",
		]);
		expect(rows[2]?.textContent).toBe("3汇总结果");
	});

	it("without a task list shows this turn's steps; a second click on an open step folds it", () => {
		render(<SyncPanel {...props} run={run()} />);
		const [first, live] = screen.getAllByTestId("v2-sync-step");
		expect(live?.dataset.focused).toBe("true");
		expect(live?.textContent).toContain("Rscript run.R");
		fireEvent.click(within(live as HTMLElement).getByRole("button", { expanded: true }));
		expect(props.onToggleStep).toHaveBeenLastCalledWith("b", true);
		fireEvent.click(within(first as HTMLElement).getByRole("button", { expanded: false }));
		expect(props.onToggleStep).toHaveBeenLastCalledWith("a", false);
	});

	it("keeps instruction files and memory out of the folders; the context fold shows the breakdown and folds", async () => {
		render(<SyncPanel {...props} run={run({ state: "done" })} />);
		const folders = within(screen.getByTestId("v2-pane-folders"));
		expect(folders.getByText("本会话还没有交付文件")).toBeTruthy();
		expect(folders.queryByText("项目说明")).toBeNull();
		const context = within(screen.getByTestId("v2-pane-context"));
		expect(await context.findByText("说明文件")).toBeTruthy();
		expect(context.getByText("记忆注入")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /跟随/ })).toBeNull();
		fireEvent.click(context.getByRole("button", { name: /^上下文/ }));
		expect(context.queryByText("说明文件")).toBeNull();
	});
});

describe("V2 SyncPanel Orca task card", () => {
	const props = {
		focusedStepId: null,
		autoSync: true,
		onToggleAutoSync: vi.fn(),
		onFocusStep: vi.fn(),
		onToggleStep: vi.fn(),
	};
	beforeEach(() => {
		useSessionsStore.setState({ activeSessionId: "s1", cwd: "/work/Bre基因家族分析" });
		vi.stubGlobal("pi", {
			onEvent: vi.fn(() => () => undefined),
			getContextBreakdown: vi.fn(async () => contextBreakdownFixture()),
		});
		useTranscriptStore.setState({
			bySession: { s1: { ...emptyTranscript(), pendingPermissions: [] } },
		});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.stubGlobal("React", React);
	});

	it("renders the top task summary card with deliverables and hides raw JSON until expanded", () => {
		const doneRun = run({
			state: "done",
			progress: 1,
			doneCount: 2,
			steps: [
				step("a", { status: "done", detail: '{"very_long_key":"raw_json_payload"}' }),
				step("b", { status: "done", detail: '{"cmd":"ls"}' }),
			],
			artifacts: [{ stepId: "b", path: "results/summary.md", title: "分析摘要" }],
		});
		render(<SyncPanel {...props} run={doneRun} view="trace" />);
		const summary = screen.getByTestId("v2-task-summary");
		expect(summary.textContent).toContain("本轮完成");
		expect(summary.textContent).toContain("分析摘要");
		expect(screen.queryByText(/raw_json_payload/)).toBeNull();
	});
});

describe("V2 SidePane (sidebar and preview are peers)", () => {
	const props = {
		run: run(),
		focusedStepId: null,
		autoSync: true,
		onToggleAutoSync: vi.fn(),
		onFocusStep: vi.fn(),
		onToggleStep: vi.fn(),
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

	it("shows the dual-tab sidebar until a link is clicked, then switches to the preview of that link", () => {
		render(<SidePane {...props} />);
		expect(screen.getByTestId("v2-sync-panel")).toBeTruthy();
		expect(screen.getByRole("tab", { name: "执行轨迹" })).toBeTruthy();
		expect(screen.getByRole("tab", { name: "文件与上下文" })).toBeTruthy();
		expect(screen.queryByRole("tab", { name: /预览/ })).toBeNull();

		fireEvent.click(screen.getByRole("tab", { name: "文件与上下文" }));
		expect(screen.getByTestId("v2-pane-folders")).toBeTruthy();
		expect(screen.getByTestId("v2-pane-context")).toBeTruthy();

		act(() => useUiStore.getState().openResourcePreview({ href: "results/volcano.pdf", label: "火山图" }));
		expect(screen.getByTestId("v2-preview").textContent).toContain("results/volcano.pdf");
		// T727: Delete in the preview's file menu asks in the product dialog, not window.confirm
		expect(screen.getByTestId("resource-reader").dataset.confirm).toBe("askTrashConfirm");
		expect(screen.getByRole("tab", { name: /火山图/ })).toBeTruthy();

		fireEvent.click(screen.getByRole("tab", { name: "执行轨迹" }));
		expect(screen.getByTestId("v2-sync-panel")).toBeTruthy();
	});

	it("closing the preview returns to the sidebar; the mirrored sidebar button hides the whole pane", () => {
		act(() => useUiStore.getState().openResourcePreview({ href: "https://example.org", label: "论文" }));
		render(<SidePane {...props} />);
		fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));
		expect(useUiStore.getState().resourcePreview).toBeNull();
		expect(screen.getByTestId("v2-sync-panel")).toBeTruthy();
		const toggle = screen.getByRole("button", { name: "收起边栏" });
		expect(toggle.className).toContain("workbench-nav-collapse");
		fireEvent.click(toggle);
		expect(props.onClose).toHaveBeenCalledOnce();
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
