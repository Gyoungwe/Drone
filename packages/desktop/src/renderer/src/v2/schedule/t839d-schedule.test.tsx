// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, botsBridge } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { mergeCalendarChips, toDateKey, useManualPlansStore } from "./manual-plans";
import { SchedulePage } from "./SchedulePage";
import { dayStart } from "./schedule-model";

function setupHost() {
	const bridge = botsBridge([
		bot("lit", {
			name: "蜻蜓",
			avatar: "dragonfly",
			schedule: [{ name: "晨间文献", task: "扫新文献", frequency: "daily", time: "08:30", enabled: true }],
		}),
	]);
	const host = {
		...bridge,
		listUpcomingRuns: vi.fn(async () => []),
		listDispatchEvents: vi.fn(async () => ({ events: [], total: 0, offset: 0 })),
		onDispatchChanged: vi.fn(() => () => undefined),
		listWaits: vi.fn(async () => []),
		cancelWait: vi.fn(async () => null),
		triggerWaitNow: vi.fn(async () => null),
		updateWait: vi.fn(async () => null),
		onItemsChanged: vi.fn(() => () => undefined),
		runRoutineNow: vi.fn(async () => null),
		getDailyDir: vi.fn(async () => "/daily"),
		getBackgroundJobsStatus: vi.fn(async () => ({ enabled: true, exhausted: false })),
	};
	vi.stubGlobal("pi", host);
	return host;
}

beforeEach(() => {
	localStorage.clear();
	useManualPlansStore.getState().resetFromStorage();
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/lab/project" });
	useBotsStore.setState(useBotsStore.getInitialState());
	useProjectsStore.setState({ loaded: true, allSessions: [], addedProjects: [] });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("Mark #24 — Schedule click-to-create, chronological sorting & Month/Week views", () => {
	it("sorts mixed Bot runs and Manual plans chronologically by startTime and keeps endTime", () => {
		const today = dayStart(Date.now());
		const d = new Date(today);
		const at11 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 11, 0).getTime();
		const base = new Map([
			[
				today,
				[
					{
						id: "u1",
						at: at11,
						botId: "lit",
						botName: "蜻蜓",
						routineName: "午间巡检",
						tone: "plan" as const,
						kind: "bot" as const,
					},
				],
			],
		]);
		const merged = mergeCalendarChips(
			base,
			[today],
			[
				{
					id: "p1",
					title: "组会汇报",
					date: toDateKey(today),
					startTime: "09:00",
					endTime: "10:30",
					repeat: "once",
					note: "",
					tag: "转录组",
					done: false,
					createdAt: 1,
				},
				{
					id: "p2",
					title: "写论文讨论",
					date: toDateKey(today),
					startTime: "15:00",
					endTime: "16:30",
					repeat: "once",
					note: "",
					tag: "",
					done: false,
					createdAt: 2,
				},
			],
			{ "lit:午间巡检": "11:30" },
			"",
		);
		const list = merged.get(today) ?? [];
		expect(list.map((c) => c.title ?? c.botName)).toEqual(["组会汇报", "蜻蜓", "写论文讨论"]);
		expect(list[0]?.endTime).toBe("10:30");
		expect(list[1]?.endTime).toBe("11:30");
	});
});

describe("Mark #24 — Schedule click-to-create & Month/Week views", () => {
	it("opens ScheduleCreateModal on clicking a day cell, saves a manual plan and supports Bot mode", async () => {
		const host = setupHost();
		render(<SchedulePage />);
		const todayDate = new Date().getDate();
		const dayBtns = await screen.findAllByTestId(`v2-sch-day-${todayDate}`);
		fireEvent.click(dayBtns[0] as HTMLElement);

		const modal = await screen.findByTestId("v2-schedule-create-modal");
		expect(modal.getAttribute("closedby")).toBe("any");
		expect(screen.getByTestId("v2-schedule-mode-pills").className).toContain("v2-sch-mode-pills");
		const submitBtn = screen.getByTestId("v2-schedule-create-submit") as HTMLButtonElement;
		expect(submitBtn.disabled).toBe(true);
		expect(screen.getByTestId("v2-schedule-create-reason").textContent).toContain("计划标题");
		const startInput = screen.getByTestId("v2-schedule-start-time");
		const titleInput = screen.getByTestId("v2-schedule-manual-title");
		expect(startInput.hasAttribute("required")).toBe(true);
		expect(titleInput.hasAttribute("required")).toBe(true);
		expect(titleInput.getAttribute("aria-required")).toBe("true");
		fireEvent.change(startInput, { target: { value: "09:30" } });
		fireEvent.change(screen.getByTestId("v2-schedule-end-time"), { target: { value: "10:30" } });
		fireEvent.change(titleInput, { target: { value: "整理实验数据" } });
		expect(submitBtn.disabled).toBe(false);
		expect(screen.queryByTestId("v2-schedule-create-reason")).toBeNull();
		fireEvent.click(submitBtn);

		const manualRow = await screen.findByTestId("v2-schedule-manual-row");
		expect(within(manualRow).getByText("整理实验数据")).toBeTruthy();
		expect(within(manualRow).getByText("09:30–10:30")).toBeTruthy();

		// 再次点日期格并切到 Bot 干活模式
		fireEvent.click(dayBtns[0] as HTMLElement);
		await screen.findByTestId("v2-schedule-create-modal");
		fireEvent.click(screen.getByRole("button", { name: "添加 Bot 干活" }));
		expect(screen.getByTestId("v2-schedule-create-reason").textContent).toContain("任务指令");
		const botTaskInput = screen.getByTestId("v2-schedule-bot-task");
		expect(botTaskInput.hasAttribute("required")).toBe(true);
		expect(botTaskInput.getAttribute("aria-required")).toBe("true");
		fireEvent.change(botTaskInput, {
			target: { value: "抓取最新 PubMed 论文" },
		});
		expect(screen.queryByTestId("v2-schedule-create-reason")).toBeNull();
		fireEvent.click(screen.getByTestId("v2-schedule-create-submit"));
		await waitFor(() => expect(host.saveBot).toHaveBeenCalled());
	});

	it("switches between Month and Week timeline views and pre-fills hour when clicking a week slot", async () => {
		setupHost();
		render(<SchedulePage />);
		fireEvent.click(await screen.findByRole("button", { name: "周" }));
		expect(await screen.findByTestId("v2-schedule-week-view")).toBeTruthy();

		const slots14 = screen.getAllByTestId("v2-sch-wk-slot-14");
		fireEvent.click(slots14[0] as HTMLElement);
		await screen.findByTestId("v2-schedule-create-modal");
		expect((screen.getByTestId("v2-schedule-start-time") as HTMLInputElement).value).toBe("14:00");
		expect((screen.getByTestId("v2-schedule-end-time") as HTMLInputElement).value).toBe("15:00");
	});
});
