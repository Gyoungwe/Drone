import type { BotSummary, DispatchEvent, UpcomingRun, WaitRecord } from "@drone/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { subscribeDispatchChanged, subscribeItemsChanged } from "../../lib/pi-events";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { scheduleItems } from "./schedule-model";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** 列表的「下次」看多远：按月的日程也能落进来。 */
const AHEAD_MS = 35 * DAY_MS;

/** 后端按时刻排序后截断到 500 条：每小时一次的日程一个月就超了，所以按周分段查再合起来。 */
async function upcomingBetween(from: number, to: number): Promise<UpcomingRun[]> {
	const spans: Array<[number, number]> = [];
	for (let start = from; start < to; start += WEEK_MS) spans.push([start, Math.min(to, start + WEEK_MS)]);
	const pages = await Promise.all(
		spans.map(([a, b]) => getPi().listUpcomingRuns({ from: a, to: b, limit: 500 })),
	);
	return pages.flat();
}

type Remote = { upcoming: UpcomingRun[]; events: DispatchEvent[]; waits: WaitRecord[] };

const EMPTY_WAITS: WaitRecord[] = [];

/**
 * 日程页的数据：名册（`useBotsStore`，保存后它自己会重读）里各 bot 的日程；
 * 月历窗与之后 35 天的应触发时刻（后端按例行任务算）；定时来源的留痕（运行记录），留痕一变就重读。
 */
export function useScheduleData(span: { from: number; to: number }, now: number) {
	const cwd = useSessionsStore((s) => s.cwd);
	const rows = useBotsStore((s) => s.rows);
	const rosterError = useBotsStore((s) => s.error);
	const [remote, setRemote] = useState<Remote | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const bots = useMemo<BotSummary[]>(() => rows.filter((row) => !row.cwd).map((row) => row.bot), [rows]);
	const items = useMemo(() => scheduleItems(bots), [bots]);
	const shape = bots.map((bot) => `${bot.id}:${bot.digest ?? ""}:${bot.enabled}`).join("|");
	const from = Math.min(span.from, now);
	const to = Math.max(span.to, now + AHEAD_MS);

	useEffect(() => {
		void useBotsStore.getState().load(cwd);
	}, [cwd]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: shape（定义变了）与 attempt（重试）只用来触发重读
	useEffect(() => {
		let live = true;
		const pi = getPi();
		const load = () =>
			Promise.all([
				upcomingBetween(from, to),
				pi.listDispatchEvents({ limit: 200 }),
				typeof pi.listWaits === "function" ? pi.listWaits({ status: "armed" }) : Promise.resolve(EMPTY_WAITS),
			])
				.then(([upcoming, page, waits]) => {
					if (!live) return;
					setRemote({ upcoming, events: page.events, waits });
					setError(null);
				})
				.catch((failure: unknown) => live && setError(String(failure)));
		void load();
		const offDispatch = subscribeDispatchChanged(() => void load());
		const offItems = subscribeItemsChanged(() => void load());
		return () => {
			live = false;
			offDispatch();
			offItems();
		};
	}, [from, to, shape, attempt]);

	const retry = useCallback(() => {
		setAttempt((n) => n + 1);
		void useBotsStore.getState().load(cwd);
	}, [cwd]);
	return { bots, items, waits: remote?.waits ?? EMPTY_WAITS, remote, error: error ?? rosterError, retry };
}
