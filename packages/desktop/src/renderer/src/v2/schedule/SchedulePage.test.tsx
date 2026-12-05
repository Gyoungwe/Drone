// @vitest-environment jsdom
import type { DispatchEvent, WaitRecord } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useConfirmStore } from "../confirm-store";
import { SchedulePage } from "./SchedulePage";

vi.stubGlobal("React", React);

const morning = {
	name: "晨间文献",
	task: "扫新文献",
	frequency: "daily" as const,
	time: "08:30",
	enabled: true,
};
const finished: DispatchEvent = {
	seq: 1,
	at: Date.now() - 60_000,
	kind: "completed",
	taskId: "t1",
	botId: "lit",
	botName: "蜻蜓",
	source: "schedule",
	triggerId: "lit.abc@manual-2026-12-02T01:00:00.000Z",
	goal: "扫新文献",
	routineName: "晨间文献",
	summary: "新增 4 篇",
	verdict: "pass",
	project: null,
	decision: { score: null, threshold: null },
};

function setup(waits: WaitRecord[] = []) {
	const bridge = botsBridge([bot("lit", { name: "蜻蜓", avatar: "dragonfly", schedule: [morning] })]);
	const host = {
		...bridge,
		listUpcomingRuns: vi.fn(async () => []),
		listDispatchEvents: vi.fn(async () => ({ events: [finished], total: 1, offset: 0 })),
		onDispatchChanged: vi.fn(() => () => undefined),
		listWaits: vi.fn(async () => waits),
		cancelWait: vi.fn(async () => null),
		onItemsChanged: vi.fn(() => () => undefined),
		runRoutineNow: vi.fn(async () => null),
		getDailyDir: vi.fn(async () => "/daily"),
		getBackgroundJobsStatus: vi.fn(async () => ({ enabled: true, exhausted: false })),
	};
	vi.stubGlobal("pi", host);
	return host;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null });
	useBotsStore.setState(useBotsStore.getInitialState());
	useProjectsStore.setState({ loaded: true, allSessions: [], addedProjects: [] });
	useConfirmStore.setState({ pending: null });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

const listTab = async () => {
	render(<SchedulePage />);
	fireEvent.click(await screen.findByRole("tab", { name: /列表/ }));
	return screen.findByTestId("v2-schedule-row");
};

describe("V2 schedule page", () => {
	it("lists a bot's schedule and runs it now by bot and entry index", async () => {
		const host = setup();
		const row = within(await listTab());
		expect(row.getByText("晨间文献")).toBeTruthy();
		expect(row.getByText("每天 08:30")).toBeTruthy();
		fireEvent.click(row.getByRole("button", { name: "立即试跑" }));
		await waitFor(() => expect(host.runRoutineNow).toHaveBeenCalledWith({ botId: "lit", index: 0 }));
		expect(row.getByRole("button", { name: "试跑中…" })).toBeTruthy();
	});

	it("pausing writes the schedule back into the bot definition", async () => {
		const host = setup();
		const row = within(await listTab());
		fireEvent.click(row.getByRole("switch"));
		await waitFor(() => expect(host.saveBot).toHaveBeenCalled());
		expect(host.saveBot.mock.calls[0]?.[0].schedule).toEqual([{ ...morning, enabled: false }]);
	});

	it("creates a monthly schedule from the editor", async () => {
		const host = setup();
		render(<SchedulePage />);
		fireEvent.click(await screen.findByRole("button", { name: "+ 新建日程" }));
		const editor = within(await screen.findByTestId("v2-schedule-editor"));
		fireEvent.change(editor.getByPlaceholderText(/每周一晨间/), { target: { value: "月度归档" } });
		fireEvent.click(editor.getByRole("button", { name: "每月几号" }));
		fireEvent.change(editor.getByRole("combobox", { name: /每月几号/ }), { target: { value: "15" } });
		fireEvent.change(editor.getByPlaceholderText(/写清楚/), { target: { value: "归档本月记录" } });
		fireEvent.click(screen.getByRole("button", { name: "创建日程" }));
		await waitFor(() => expect(host.saveBot).toHaveBeenCalled());
		expect(host.saveBot.mock.calls[0]?.[0].schedule?.[1]).toEqual({
			name: "月度归档",
			task: "归档本月记录",
			frequency: "monthly",
			monthDay: 15,
			time: "08:30",
			enabled: true,
		});
	});

	it("shows scheduled runs with their result and the trial mark in run history", async () => {
		setup();
		render(<SchedulePage />);
		fireEvent.click(await screen.findByRole("tab", { name: /运行记录/ }));
		const row = within(await screen.findByTestId("v2-schedule-history-row"));
		expect(row.getByText("已完成")).toBeTruthy();
		expect(row.getByText("新增 4 篇")).toBeTruthy();
		expect(row.getByText(/试跑/)).toBeTruthy();
	});
});

describe("V2 schedule page — bot_wait", () => {
	it("merges armed bot_wait entries in calendar & list and cancels them after confirmation", async () => {
		const dueToday = new Date(Date.now() + 60_000).toISOString();
		const waits: WaitRecord[] = [
			{
				id: "wait-1",
				botId: "lit",
				projectDir: "/lab/nemopteridae",
				deadlineAt: dueToday,
				prompt: "搜索旌蛉最新文献",
				once: true,
				status: "armed",
				createdAt: new Date().toISOString(),
			},
		];
		const host = setup(waits);
		render(<SchedulePage />);
		const calRow = within(await screen.findByTestId("v2-schedule-wait-row"));
		expect(calRow.getByText("搜索旌蛉最新文献")).toBeTruthy();
		expect(calRow.getByText("一次性定时")).toBeTruthy();
		expect(calRow.getByText("nemopteridae")).toBeTruthy();

		fireEvent.click(screen.getByRole("tab", { name: /列表/ }));
		const listRow = within(await screen.findByTestId("v2-schedule-wait-row"));
		fireEvent.click(listRow.getByRole("button", { name: "取消等待" }));
		await waitFor(() => expect(useConfirmStore.getState().pending?.danger).toBe(true));
		expect(host.cancelWait).not.toHaveBeenCalled();
		useConfirmStore.getState().settle(true);
		await waitFor(() => expect(host.cancelWait).toHaveBeenCalledWith("wait-1"));
	});

	it("renders pure event waits without deadlineAt cleanly without Invalid Date", async () => {
		const waits: WaitRecord[] = [
			{
				id: "wait-event-1",
				botId: "lit",
				eventTopic: "handoff.completed",
				prompt: "交接完成后自动同步摘要",
				once: true,
				status: "armed",
				createdAt: new Date().toISOString(),
			},
		];
		setup(waits);
		render(<SchedulePage />);
		const calRow = within(await screen.findByTestId("v2-schedule-wait-row"));
		expect(calRow.getByText("交接完成后自动同步摘要")).toBeTruthy();
		expect(calRow.getByText("事件等待")).toBeTruthy();
		expect(calRow.getByText(/handoff\.completed/)).toBeTruthy();
		expect(document.body.textContent).not.toContain("Invalid Date");
		expect(document.body.textContent).not.toContain("NaN");
	});
});
