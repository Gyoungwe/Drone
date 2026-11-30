// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useHandoffAttentionStore } from "../../stores/handoff-attention";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useSubagentsStore } from "../../stores/subagents";
import { useUiStore } from "../../stores/ui";
import { memoryBridge } from "../memory/fixtures/memory-fixtures";
import { WorkbenchNav } from "../workbench/WorkbenchNav";
import { BotModeView } from "./BotModeView";
import { bot, botsBridge, morningRoster, runRecord } from "./fixtures/bot-fixtures";
import { blockedWithQuestions, handoff, handoffBridge, report } from "./fixtures/handoff-fixtures";

vi.hoisted(() => {
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: () => ({
			matches: false,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
});
vi.stubGlobal("React", React);

function Shell() {
	const view = useUiStore((s) => s.view);
	return (
		<>
			<WorkbenchNav />
			{(view === "bots" || view === "memory") && <BotModeView view={view} />}
		</>
	);
}

/** 早晨：分析 bot 今早的那次工作卡住了并带两个问题；周一那次通过。审核 bot 昨晚记了一条判断。 */
function morning() {
	const stuck = blockedWithQuestions("r-today");
	const monday = handoff("r-monday", { report: report("pass") });
	const runs = {
		analysis: [
			runRecord("analysis", { runId: "r-today", handoffId: "r-today", botName: "分析" }),
			runRecord("analysis", { runId: "r-monday", handoffId: "r-monday", botName: "分析" }),
		],
	};
	const bridge = {
		...memoryBridge(),
		...botsBridge(morningRoster(), runs),
		...handoffBridge([stuck, monday]),
	};
	vi.stubGlobal("pi", bridge);
	return { bridge, stuck };
}

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("drone.sidebar.collapsed", "1");
	useI18nStore.setState({ language: "zh" });
	useUiStore.setState({ view: "chat" });
	useSessionsStore.setState({ cwd: "/work/rice-drought", models: [] });
	useSettingsStore.setState({ modelPrefs: null, open: false });
	useBotsStore.setState(useBotsStore.getInitialState());
	useHandoffAttentionStore.setState(useHandoffAttentionStore.getInitialState());
	useSubagentsStore.setState({ runsBySession: {} });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

async function openAnalysisHistory(): Promise<HTMLElement> {
	fireEvent.click(await screen.findByRole("button", { name: "Bot，有 1 件事等你定" }));
	const roster = await screen.findByRole("listbox", { name: "Bot 名册" });
	const analysis = await within(roster).findByRole("option", { name: /^分析/u });
	await waitFor(() => expect(analysis.textContent).toContain("有 1 件事等你定"));
	fireEvent.click(analysis);
	return screen.findByRole("region", { name: "历次工作" });
}

describe("早晨场景：等你的一件事 → 卡住的任务书 → 记忆页改一条判断 → 撤销", () => {
	it("walks from the nav count to the stuck brief, then edits and undoes a reviewer's judgement", async () => {
		const { bridge } = morning();
		render(<Shell />);
		const history = await openAnalysisHistory();
		const today = await waitFor(() => {
			const row = history.querySelector('[data-run="r-today"]') as HTMLElement;
			expect(within(row).getByTestId("handoff-badges").textContent).toBe("卡住了等你定");
			return row;
		});
		const card = within(today).getByRole("region", { name: "任务书与回报" });
		expect(card.textContent).toContain("补入第二批样本后");
		expect(within(card).getAllByText(/^(要回答|用什么|合格标准|怎么核对|要交回)$/u)).toHaveLength(5);
		expect(
			within(within(card).getByRole("region", { name: "等你定" })).getAllByRole("listitem"),
		).toHaveLength(2);
		const monday = history.querySelector('[data-run="r-monday"]') as HTMLElement;
		expect(within(monday).getByTestId("handoff-badges").textContent).toBe("通过");

		fireEvent.click(screen.getByRole("button", { name: "记忆" }));
		const project = await screen.findByRole("region", { name: "当前项目：rice-drought" });
		const judgement = within(project).getByRole("listitem", { name: "批次效应不显著" });
		await waitFor(() => expect(judgement.textContent).toContain("审核"));
		expect(judgement.textContent).toContain("判断");
		fireEvent.click(within(judgement).getByRole("button", { name: "改" }));
		const form = screen.getByRole("form", { name: "修改「批次效应不显著」" });
		fireEvent.change(within(form).getByLabelText("内容"), {
			target: { value: "批次效应是否显著，还需要复核。" },
		});
		await act(async () => {
			fireEvent.click(within(form).getByRole("button", { name: "保存" }));
		});
		await waitFor(() =>
			expect(within(project).getByRole("listitem", { name: "批次效应不显著" }).textContent).toContain(
				"还需要复核",
			),
		);
		await act(async () => {
			fireEvent.click(within(screen.getByRole("status")).getByRole("button", { name: "撤销" }));
		});
		expect(bridge.memoryUndo).toHaveBeenCalledTimes(1);
		await waitFor(() =>
			expect(within(project).getByRole("listitem", { name: "批次效应不显著" }).textContent).toContain(
				"可以不校正",
			),
		);
	});
});

describe("导航上的「等你」数字算上卡住了且带问题的交接", () => {
	it("adds one for a stuck report with questions and drops back once handled", async () => {
		const { bridge } = morning();
		// T671：「已处理」只在宿主的记录里，浏览器本地存储不再被读写。
		const getItem = vi.spyOn(Storage.prototype, "getItem");
		const setItem = vi.spyOn(Storage.prototype, "setItem");
		render(<Shell />);
		const history = await openAnalysisHistory();
		// 名册上只有分析 bot 那一行带数字，与导航的 1 一致
		const roster = screen.getByRole("listbox", { name: "Bot 名册" });
		const marked = within(roster)
			.getAllByRole("option")
			.filter((option) => option.textContent?.includes("件事等你定"));
		expect(marked.map((option) => option.textContent?.match(/有 (\d+) 件事/u)?.[1])).toEqual(["1"]);
		const today = await waitFor(() => history.querySelector('[data-run="r-today"]') as HTMLElement);
		fireEvent.click(await within(today).findByRole("button", { name: "我已处理" }));
		await screen.findByRole("button", { name: "Bot" });
		expect(within(today).getByTestId("handoff-badges").textContent).toBe("卡住了");
		expect(bridge.markHandoffHandled).toHaveBeenCalledWith("r-today");
		const touched = [...getItem.mock.calls, ...setItem.mock.calls].map(([key]) => key);
		expect(touched.filter((key) => /handoff|handled/iu.test(key))).toEqual([]);

		// The bot reports again: the "handled" mark in the record is for the earlier report, so it waits again.
		const handledRecord = bridge.handoffState.records.find((record) => record.runId === "r-today");
		const asksAgain = report("blocked", {
			questions: [{ id: "q9", question: "再问一次", reason: "" }],
			submittedAt: Date.UTC(2026, 10, 30, 5),
		});
		expect(handledRecord?.handled).toBeDefined();
		act(() => handledRecord && bridge.emit({ ...handledRecord, report: asksAgain }));
		await screen.findByRole("button", { name: "Bot，有 1 件事等你定" });
	});

	it("counts a stuck report for a bot defined only in the open project", async () => {
		const labQc = bot("lab-qc", { name: "实验室质控", source: "project", approval: "approved" });
		const stuck = { ...blockedWithQuestions("r-lab"), toBotId: "lab-qc", toBotName: "实验室质控" };
		const bridge = { ...botsBridge([...morningRoster(), labQc], {}), ...handoffBridge([stuck]) };
		bridge.listBots.mockImplementation(async (query) => [...morningRoster(), ...(query.cwd ? [labQc] : [])]);
		vi.stubGlobal("pi", bridge);
		render(<Shell />);
		await screen.findByRole("button", { name: "Bot，有 1 件事等你定" });
	});

	it("does not count a host-written stuck note, which has no questions", async () => {
		const host = handoff("r-host", {
			report: report("blocked", { author: "host", hostReason: "run-failed", evidence: [] }),
		});
		const bridge = { ...botsBridge(morningRoster(), {}), ...handoffBridge([host]) };
		vi.stubGlobal("pi", bridge);
		render(<Shell />);
		await waitFor(() => expect(bridge.listHandoffs).toHaveBeenCalledTimes(morningRoster().length));
		await act(async () => undefined);
		expect(useHandoffAttentionStore.getState().waiting).toEqual({});
		expect(screen.getByRole("button", { name: "Bot" })).toBeTruthy();
	});
});
