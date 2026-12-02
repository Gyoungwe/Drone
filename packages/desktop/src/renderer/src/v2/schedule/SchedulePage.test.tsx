// @vitest-environment jsdom
import type { DispatchEvent } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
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

function setup() {
	const bridge = botsBridge([bot("lit", { name: "蜻蜓", avatar: "dragonfly", schedule: [morning] })]);
	const host = {
		...bridge,
		listUpcomingRuns: vi.fn(async () => []),
		listDispatchEvents: vi.fn(async () => ({ events: [finished], total: 1, offset: 0 })),
		onDispatchChanged: vi.fn(() => () => undefined),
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
