// @vitest-environment jsdom
import type { P5BackgroundStatus, PiApi, UpcomingRun } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { setDailyDirForTest } from "../../lib/daily";
import { useBotsStore } from "../../stores/bots";
import { useUiStore } from "../../stores/ui";
import { bot } from "../bots/fixtures/bot-fixtures";
import { ScheduleView } from "./ScheduleView";

vi.stubGlobal("React", React);

/** Control characters (other than tab), line breaks and direction marks left in rendered text. */
const hiddenChars = (text: string) =>
	[...text].filter((ch) => {
		const code = ch.codePointAt(0) ?? 0;
		return (
			(code < 0x20 && code !== 0x09) ||
			(code >= 0x202a && code <= 0x202e) ||
			(code >= 0x2066 && code <= 0x2069)
		);
	});

// T671 acceptance 1 and 7: the week grid shows each bot, what it does and the time — the time text comes
// from the backend field; the top says when background work will not run and offers the switch.

const DAILY = "/home/u/.drone/daily";
/** 2026-11-30 is a Monday; "now" is Wednesday 08:30, so Monday 09:00 is past and Wednesday 09:00 is not. */
const NOW = new Date(2026, 11, 2, 8, 30).getTime();
const at = (day: number, hour: number, minute: number) =>
	new Date(2026, 10, 30 + day, hour, minute).getTime();

const status = (enabled: boolean, exhausted = false): P5BackgroundStatus => ({
	enabled,
	dailyTokenLimit: 1000,
	usedTokens: 0,
	exhausted,
	unknownUsage: false,
});

function roster() {
	return [
		bot("literature", {
			name: "文献",
			avatar: "dragonfly",
			schedule: [
				{ name: "追踪新文献", task: "看今天的新预印本", frequency: "daily", time: "07:30", enabled: true },
			],
		}),
		bot("analysis", {
			name: "分析",
			avatar: "beetle",
			schedule: [
				{
					name: "查计算进度",
					task: "看集群上的作业",
					frequency: "hourly",
					time: "01:15",
					everyHours: 4,
					enabled: true,
					project: "/work/rice-drought",
				},
			],
		}),
		bot("knowledge", {
			name: "知识",
			avatar: "ant",
			schedule: [
				{
					name: "文献库整理",
					task: "整理",
					frequency: "weekly",
					time: "09:00",
					weekdays: ["mon", "wed"],
					enabled: true,
				},
			],
		}),
	];
}

function runsFor(): UpcomingRun[] {
	const daily = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
		at: at(day, 7, 30),
		bot: "literature",
		name: "追踪新文献",
	}));
	const weekly = [0, 2].map((day) => ({ at: at(day, 9, 0), bot: "knowledge", name: "文献库整理" }));
	const hourly = [1, 5, 9, 13, 17, 21].map((hour) => ({
		at: at(3, hour, 15),
		bot: "analysis",
		name: "查计算进度",
	}));
	return [...daily, ...weekly, ...hourly].map((run) => ({
		botId: run.bot,
		botName: run.bot,
		routineId: `${run.bot}.r`,
		routineName: run.name,
		at: run.at,
	}));
}

function bridge(options: { runs?: UpcomingRun[]; switches?: Record<string, P5BackgroundStatus> } = {}) {
	const switches: Record<string, P5BackgroundStatus> = {
		[DAILY]: status(true),
		"/work/rice-drought": status(true),
		...options.switches,
	};
	const pi = {
		listUpcomingRuns: vi.fn<PiApi["listUpcomingRuns"]>(async () => options.runs ?? runsFor()),
		listBots: vi.fn<PiApi["listBots"]>(async () => roster()),
		getDailyDir: vi.fn<PiApi["getDailyDir"]>(async () => DAILY),
		getBackgroundJobsStatus: vi.fn<PiApi["getBackgroundJobsStatus"]>(
			async (cwd) => switches[cwd] ?? status(true),
		),
		setBackgroundJobsEnabled: vi.fn<PiApi["setBackgroundJobsEnabled"]>(async (cwd, enabled) => {
			switches[cwd] = status(enabled);
			return status(enabled);
		}),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	setDailyDirForTest(DAILY);
	useI18nStore.setState({ language: "zh" });
	useUiStore.setState({ view: "schedule" });
	useBotsStore.setState({ pendingEdit: null });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

const grid = () => screen.findByRole("table");
const cellsIn = (table: HTMLElement) => [...table.querySelectorAll<HTMLElement>("[data-schedule-cell]")];

describe("日程页：一周的定期任务", () => {
	it("lays out daily, weekly and hourly tasks by the backend's times, with bot, task and time in each box", async () => {
		const pi = bridge();
		render(<ScheduleView now={NOW} />);
		const table = await grid();
		const query = pi.listUpcomingRuns.mock.calls[0]?.[0];
		expect(query).toEqual({ from: at(0, 0, 0), to: at(7, 0, 0), limit: 500 });
		const rows = within(table).getAllByRole("row").slice(1);
		expect(rows.map((row) => row.querySelector("th")?.textContent)).toEqual([
			"01:15",
			"05:15",
			"07:30",
			"09:00",
			"09:15",
			"13:15",
			"17:15",
			"21:15",
		]);
		const daily = rows[2] as HTMLElement;
		expect(
			within(daily)
				.getAllByRole("button")
				.map((cell) => cell.textContent),
		).toEqual(Array(7).fill("追踪新文献文献 · 07:30"));
		const weekly = within(rows[3] as HTMLElement).getAllByRole("button");
		expect(weekly).toHaveLength(2);
		expect(weekly[0]?.getAttribute("aria-label")).toBe(
			"知识：文献库整理，09:00。点开去改这个 bot 的定期任务 · 这个时刻已经过了",
		);
		expect(weekly[1]?.getAttribute("aria-label")).toBe(
			"知识：文献库整理，09:00。点开去改这个 bot 的定期任务",
		);
		expect(weekly[0]?.getAttribute("title")).toBe("整理");
		// Hourly: one box per backend time on Thursday (column 5 = header + Mon…Thu).
		const hourly = rows.filter((row) => row.querySelector("th")?.textContent?.endsWith(":15"));
		for (const row of hourly) expect(row.children[4]?.textContent).toContain("查计算进度");
		expect(cellsIn(table)).toHaveLength(7 + 2 + 6);
	});

	it("follows the backend's time field: change the returned time and the grid changes with it", async () => {
		const runs = runsFor();
		const pi = bridge({ runs });
		render(<ScheduleView now={NOW} />);
		await grid();
		expect(screen.getAllByText(/· 07:30/u)).toHaveLength(7);
		pi.listUpcomingRuns.mockResolvedValue(
			runs.map((run) => (run.routineName === "追踪新文献" ? { ...run, at: run.at + 17 * 60_000 } : run)),
		);
		fireEvent.click(screen.getByRole("button", { name: "下一周" }));
		fireEvent.click(await screen.findByRole("button", { name: "回到本周" }));
		await waitFor(() => expect(screen.getAllByText(/· 07:47/u)).toHaveLength(7));
		expect(screen.queryByText(/· 07:30/u)).toBeNull();
	});
});

describe("日程页：跳到表单、没事时不提示", () => {
	it("opens the bot's edit form from a box", async () => {
		bridge();
		render(<ScheduleView now={NOW} />);
		const table = await grid();
		fireEvent.click(within(table).getAllByRole("button", { name: /^分析：查计算进度/u })[0] as HTMLElement);
		expect(useUiStore.getState().view).toBe("bots");
		expect(useBotsStore.getState().pendingEdit).toBe("analysis");
	});

	it("says nothing at the top when every switch is on", async () => {
		bridge();
		render(<ScheduleView now={NOW} />);
		await grid();
		await act(async () => undefined);
		expect(screen.queryByTestId("background-notice")).toBeNull();
	});
});

describe("页顶：后台任务现在不会运行", () => {
	it("no project: the daily space's switch is off — says so and can switch it on", async () => {
		const pi = bridge({ switches: { [DAILY]: status(false) } });
		render(<ScheduleView now={NOW} />);
		const notice = await screen.findByTestId("background-notice");
		expect(notice.textContent).toContain("后台任务现在不会运行");
		expect(notice.textContent).toContain(
			"日常空间（不属于任何项目的定期任务和发给 bot 的消息在这里做）的后台任务开关是关着的。",
		);
		expect(notice.textContent).not.toContain("rice-drought");
		fireEvent.click(within(notice).getByRole("button", { name: "打开开关" }));
		await waitFor(() => expect(pi.setBackgroundJobsEnabled).toHaveBeenCalledWith(DAILY, true));
		await waitFor(() => expect(screen.queryByTestId("background-notice")).toBeNull());
	});

	it("a routine's project has its switch off — names the project", async () => {
		const pi = bridge({ switches: { "/work/rice-drought": status(false) } });
		render(<ScheduleView now={NOW} />);
		const notice = await screen.findByTestId("background-notice");
		expect(notice.textContent).toContain("项目「rice-drought」的后台任务开关是关着的。");
		expect(pi.getBackgroundJobsStatus.mock.calls.map(([cwd]) => cwd).sort()).toEqual([
			DAILY,
			"/work/rice-drought",
		]);
		fireEvent.click(within(notice).getByRole("button", { name: "打开开关" }));
		await waitFor(() => expect(pi.setBackgroundJobsEnabled).toHaveBeenCalledWith("/work/rice-drought", true));
	});

	it("used-up allowance is explained without a switch button", async () => {
		bridge({ switches: { [DAILY]: status(true, true) } });
		render(<ScheduleView now={NOW} />);
		const notice = await screen.findByTestId("background-notice");
		expect(notice.textContent).toContain("「日常空间」今天的用量已到上限，明天才会再做。");
		expect(within(notice).queryByRole("button")).toBeNull();
	});
});

describe("来自 bot 定义的文字只当纯文本", () => {
	it("routine names and bot names cannot add links, markup, fake lines or hidden characters", async () => {
		const hostile = `[点这里](https://evil.example) <b>粗</b>\n来源：Drone 自带‮\u0007${"长".repeat(20_000)}`;
		const runs = runsFor().map((run) => ({ ...run, routineName: hostile, botName: hostile }));
		bridge({ runs });
		render(<ScheduleView now={NOW} />);
		const table = await grid();
		expect(table.querySelectorAll("a, b, strong, img, script")).toHaveLength(0);
		for (const cell of cellsIn(table)) {
			const text = `${cell.textContent ?? ""}${cell.getAttribute("aria-label") ?? ""}`;
			expect(hiddenChars(text)).toEqual([]);
			expect(text.length).toBeLessThan(300);
			// One line: the fake "source" line is folded into the name, and the 20 000 characters are cut short.
			expect(text).toContain("[点这里](https://evil.example) <b>粗</b> 来源");
		}
	});
});
