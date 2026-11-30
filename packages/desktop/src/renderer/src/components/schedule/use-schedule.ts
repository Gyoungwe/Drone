import type { BotScheduleEntry, BotSummary, UpcomingRun } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 第 offset 周（0 = 本周）的周一 0 点到下周一 0 点（本地时间）。这只是查询的时间窗：
 * 每一格什么时候触发由后端按例行任务算（listUpcomingRuns），界面不自己推算触发日期。
 */
export function weekWindow(offset: number, now: number): { from: number; to: number; days: number[] } {
	const today = new Date(now);
	const monday = new Date(
		today.getFullYear(),
		today.getMonth(),
		today.getDate() - ((today.getDay() + 6) % 7),
	);
	const start = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + offset * 7);
	const days = Array.from({ length: 7 }, (_, i) =>
		new Date(start.getFullYear(), start.getMonth(), start.getDate() + i).getTime(),
	);
	const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7).getTime();
	return { from: start.getTime(), to: end, days };
}

/** 一格里的一次：后端给的时刻 + 名册里这条例行任务的设定（「做什么」、在哪个项目）。 */
export interface ScheduleCell {
	run: UpcomingRun;
	bot: BotSummary | undefined;
	entry: BotScheduleEntry | undefined;
}

export function cellsFor(runs: readonly UpcomingRun[], bots: readonly BotSummary[]): ScheduleCell[] {
	return runs.map((run) => {
		const bot = bots.find((candidate) => candidate.id === run.botId);
		const entry = bot?.schedule.find((item) => item.name === run.routineName);
		return { run, bot, entry };
	});
}

/** 本地时刻「HH:MM」：只是把后端给的毫秒数写成字。 */
export function clockText(at: number): string {
	const d = new Date(at);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 这一格落在第几天（0–6）：按本地日期比，不按 24 小时整除（夏令时那天不是 24 小时）。 */
export function dayIndex(at: number, days: readonly number[]): number {
	const d = new Date(at);
	const key = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const index = days.indexOf(key);
	return index >= 0 ? index : Math.min(6, Math.max(0, Math.floor((at - (days[0] ?? 0)) / DAY_MS)));
}

type Loaded =
	| { state: "loading" }
	| { state: "error"; error: string }
	| { state: "ready"; cells: ScheduleCell[]; bots: BotSummary[] };

/** 日程页的数据：某一周的应触发时刻（后端算）与全局名册。 */
export function useScheduleWeek(offset: number, now: number) {
	const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
	const [attempt, setAttempt] = useState(0);
	const week = weekWindow(offset, now);
	const { from, to } = week;
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt 只用来触发重读
	useEffect(() => {
		let live = true;
		setLoaded({ state: "loading" });
		const pi = getPi();
		Promise.all([pi.listUpcomingRuns({ from, to, limit: 500 }), pi.listBots({})])
			.then(([runs, bots]) => live && setLoaded({ state: "ready", cells: cellsFor(runs, bots), bots }))
			.catch((error: unknown) => live && setLoaded({ state: "error", error: String(error) }));
		return () => {
			live = false;
		};
	}, [from, to, attempt]);
	const retry = useCallback(() => setAttempt((n) => n + 1), []);
	return { week, loaded, retry };
}
