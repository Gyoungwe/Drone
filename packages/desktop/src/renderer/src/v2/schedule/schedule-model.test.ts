import type { DispatchEvent } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { bot } from "../../components/bots/fixtures/bot-fixtures";
import {
	dayChips,
	dayStart,
	filterItems,
	historyRows,
	monthGrid,
	nextRun,
	scheduleItems,
} from "./schedule-model";

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m, d, h, min).getTime();

const event = (seq: number, patch: Partial<DispatchEvent>): DispatchEvent => ({
	seq,
	at: 0,
	kind: "completed",
	taskId: "t1",
	botId: "lit",
	botName: "蜻蜓",
	source: "schedule",
	triggerId: "lit.abc@2026-12-01T00:30:00.000Z",
	goal: "扫新文献",
	routineName: "晨间文献",
	project: null,
	decision: { score: null, threshold: null },
	...patch,
});

const roster = [
	bot("lit", {
		name: "蜻蜓",
		schedule: [
			{ name: "晨间文献", task: "扫新文献", frequency: "daily", time: "08:30", enabled: true },
			{
				name: "周报",
				task: "汇总本周",
				frequency: "weekly",
				weekdays: ["fri"],
				time: "17:30",
				enabled: false,
			},
		],
	}),
	bot("proj", {
		source: "project",
		schedule: [{ name: "x", task: "y", frequency: "daily", time: "09:00", enabled: true }],
	}),
];

describe("schedule model", () => {
	it("flattens each global bot's schedule into items addressed by bot and index", () => {
		const items = scheduleItems(roster);
		expect(items.map((item) => item.key)).toEqual(["lit#0", "lit#1"]);
		expect(filterItems(items, "本周", "").map((item) => item.entry.name)).toEqual(["周报"]);
		expect(filterItems(items, "", "other")).toEqual([]);
	});

	it("lays out a Monday-first six-week month grid", () => {
		const grid = monthGrid(2026, 11);
		expect(grid.days).toHaveLength(42);
		expect(grid.days[0]).toBe(at(2026, 10, 30));
		expect(grid.to).toBe(at(2027, 0, 11));
	});

	it("turns schedule endings into history rows with duration and the trial mark", () => {
		const rows = historyRows([
			event(3, {
				at: at(2026, 11, 2, 9),
				triggerId: "lit.abc@manual-2026-12-02T01:00:00.000Z",
				verdict: "issue",
				taskId: "t2",
			}),
			event(2, { kind: "started", at: at(2026, 11, 1, 8, 30) }),
			event(1, { at: at(2026, 11, 1, 8, 31), summary: "新增 4 篇" }),
			event(4, { source: "channel", at: at(2026, 11, 2, 10) }),
		]);
		expect(rows.map((row) => [row.status, row.manual, row.summary])).toEqual([
			["issue", true, "扫新文献"],
			["pass", false, "新增 4 篇"],
		]);
		expect(rows[1]?.startedAt).toBe(at(2026, 11, 1, 8, 30));
	});

	it("fills days with past runs and only future, listed plan times; paused items have no next run", () => {
		const items = scheduleItems(roster);
		const now = at(2026, 11, 2, 12);
		const upcoming = [
			{
				botId: "lit",
				botName: "蜻蜓",
				routineId: "lit.a",
				routineName: "晨间文献",
				at: at(2026, 11, 2, 8, 30),
			},
			{
				botId: "lit",
				botName: "蜻蜓",
				routineId: "lit.a",
				routineName: "晨间文献",
				at: at(2026, 11, 3, 8, 30),
			},
			{ botId: "gone", botName: "?", routineId: "gone.a", routineName: "旧的", at: at(2026, 11, 3, 9) },
		];
		const history = historyRows([event(1, { at: at(2026, 11, 1, 8, 31), verdict: "blocked" })]);
		const chips = dayChips(items, upcoming, history, now);
		expect(chips.get(dayStart(at(2026, 11, 1)))?.map((chip) => chip.tone)).toEqual(["warn"]);
		expect(chips.get(dayStart(at(2026, 11, 2)))).toBeUndefined();
		expect(chips.get(dayStart(at(2026, 11, 3)))?.map((chip) => chip.tone)).toEqual(["plan"]);
		const [daily, weekly] = items;
		expect(daily && nextRun(daily, upcoming, now)).toBe(at(2026, 11, 3, 8, 30));
		expect(weekly && nextRun(weekly, upcoming, now)).toBeNull();
	});
});
