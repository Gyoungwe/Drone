import type { UpcomingRun } from "@drone/shared";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { BackgroundNotice } from "../../components/schedule/BackgroundNotice";
import { useT } from "../../i18n";
import { StreamBar } from "../settings/parts";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import "../settings/settings.css";
import "../skills/skills.css";
import { DayHeader, type MonthCursor, MonthGrid } from "./ScheduleCalendar";
import { type EditorTarget, ScheduleEditor } from "./ScheduleEditor";
import { HistoryItem, RunDetailModal, ScheduleHistory } from "./ScheduleHistory";
import { PageHead, type ScheduleTab, SectionLabel, Toolbar } from "./ScheduleParts";
import { type RowEnv, ScheduleRow } from "./ScheduleRow";
import { reportScheduleFailure, setScheduleEnabled } from "./schedule-actions";
import {
	dayChips,
	dayStart,
	filterHistory,
	filterItems,
	type HistoryRow,
	historyRows,
	itemsOnDay,
	monthGrid,
	nextRun,
	runMatches,
	type ScheduleItem,
} from "./schedule-model";
import { useRunNow } from "./use-run-now";
import { useScheduleData } from "./use-schedule-data";
import "./schedule.css";

const EMPTY: UpcomingRun[] = [];

/** 「现在」每分钟走一格：下次触发、今天的格子与过去 / 将来的分界跟着动，又不会每次渲染都重查。 */
function useMinuteClock(): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);
	return now;
}

function useToggle() {
	const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
	const toggle = (item: ScheduleItem, enabled: boolean) => {
		setBusy((prev) => new Set(prev).add(item.key));
		setScheduleEnabled(item, enabled)
			.catch(reportScheduleFailure)
			.finally(() => setBusy((prev) => new Set([...prev].filter((key) => key !== item.key))));
	};
	return { busy, toggle };
}

function usePageState(now: number) {
	const [tab, setTab] = useState<ScheduleTab>("calendar");
	const [query, setQuery] = useState("");
	const [botId, setBotId] = useState("");
	const [cursor, setCursor] = useState<MonthCursor>(() => {
		const d = new Date(now);
		return { year: d.getFullYear(), month: d.getMonth() };
	});
	const [selected, setSelected] = useState(() => dayStart(now));
	const [editor, setEditor] = useState<EditorTarget | null>(null);
	const [detail, setDetail] = useState<HistoryRow | null>(null);
	return {
		tab,
		setTab,
		query,
		setQuery,
		botId,
		setBotId,
		cursor,
		setCursor,
		selected,
		setSelected,
		editor,
		setEditor,
		detail,
		setDetail,
	};
}

/** 按搜索词与 bot 过滤：日程条目与运行记录 */
function useFilteredSchedule(data: ReturnType<typeof useScheduleData>, query: string, botId: string) {
	const items = useMemo(() => filterItems(data.items, query, botId), [data.items, query, botId]);
	const history = useMemo(
		() => filterHistory(historyRows(data.remote?.events ?? []), query, botId),
		[data.remote, query, botId],
	);
	return { items, history };
}

/** 左侧导航「日程」（负责人设计稿 ScheduleView）：日历 / 列表 / 运行记录，日程存在各 bot 的定义里。 */
export function SchedulePage() {
	const t = useT();
	const now = useMinuteClock();
	const page = usePageState(now);
	const grid = useMemo(() => monthGrid(page.cursor.year, page.cursor.month), [page.cursor]);
	const data = useScheduleData(grid, now);
	const upcoming = data.remote?.upcoming ?? EMPTY;
	const { items, history } = useFilteredSchedule(data, page.query, page.botId);
	const trial = useRunNow(data.items);
	const toggle = useToggle();
	const env: RowEnv = {
		now,
		running: trial.running,
		busy: toggle.busy,
		onRun: trial.run,
		onEdit: (item) => page.setEditor({ kind: "edit", item }),
		onToggle: toggle.toggle,
	};
	const editableBots = data.bots.filter((bot) => bot.source !== "project");
	const lastOf = (item: ScheduleItem) => history.find((row) => runMatches(item, row));
	const row = (item: ScheduleItem) => (
		<ScheduleRow
			key={item.key}
			item={item}
			next={nextRun(item, upcoming, now)}
			last={lastOf(item)}
			env={env}
		/>
	);
	const views = {
		calendar: () => (
			<CalendarView
				page={page}
				grid={grid}
				items={items}
				upcoming={upcoming}
				history={history}
				now={now}
				row={row}
				bots={data.bots}
			/>
		),
		list: () => <ListView items={items} total={data.items.length} row={row} />,
		history: () => <ScheduleHistory rows={history} bots={data.bots} now={now} onOpen={page.setDetail} />,
	};
	return (
		<WorkbenchShell>
			<div className="v2-cap-view" data-testid="v2-schedule">
				<div className="v2-cap-col">
					<PageHead onCreate={() => page.setEditor({ kind: "create" })} />
					<Toolbar
						tab={page.tab}
						onTab={page.setTab}
						counts={{ list: data.items.length, history: history.length }}
						query={page.query}
						onQuery={page.setQuery}
						botId={page.botId}
						onBot={page.setBotId}
						bots={editableBots}
					/>
					<StreamBar active={trial.running.size > 0 || !data.remote} />
					<BackgroundNotice bots={data.bots} />
					{data.error ? (
						<div className="v2-cap-error" role="alert">
							{t("schedule.v2.loadFailed", { detail: data.error })}{" "}
							<button type="button" className="v2-cap-btn is-small" onClick={data.retry}>
								{t("schedule.v2.retry")}
							</button>
						</div>
					) : (
						views[page.tab]()
					)}
				</div>
				{page.editor && (
					<ScheduleEditor target={page.editor} bots={editableBots} onClose={() => page.setEditor(null)} />
				)}
				{page.detail && <RunDetailModal row={page.detail} onClose={() => page.setDetail(null)} />}
			</div>
		</WorkbenchShell>
	);
}

function CalendarView(props: {
	page: ReturnType<typeof usePageState>;
	grid: ReturnType<typeof monthGrid>;
	items: readonly ScheduleItem[];
	upcoming: readonly UpcomingRun[];
	history: readonly HistoryRow[];
	now: number;
	row: (item: ScheduleItem) => ReactNode;
	bots: ReturnType<typeof useScheduleData>["bots"];
}) {
	const t = useT();
	const { page, now } = props;
	const chips = useMemo(
		() => dayChips(props.items, props.upcoming, props.history, now),
		[props.items, props.upcoming, props.history, now],
	);
	const planned = itemsOnDay(props.items, props.upcoming, page.selected, now);
	const past = props.history.filter((row) => dayStart(row.at) === page.selected);
	return (
		<>
			<MonthGrid
				cursor={page.cursor}
				days={props.grid.days}
				chips={chips}
				selected={page.selected}
				now={now}
				onMonth={page.setCursor}
				onSelect={page.setSelected}
			/>
			<DayHeader
				day={page.selected}
				count={planned.length + past.length}
				onCreate={() => page.setEditor({ kind: "create", day: page.selected })}
			/>
			{planned.map(props.row)}
			{past.map((row) => (
				<HistoryItem
					key={row.id}
					row={row}
					bot={props.bots.find((bot) => bot.id === row.botId)}
					now={now}
					onOpen={page.setDetail}
				/>
			))}
			{planned.length + past.length === 0 && <p className="v2-cap-empty">{t("schedule.v2.dayEmpty")}</p>}
		</>
	);
}

function ListView({
	items,
	total,
	row,
}: {
	items: readonly ScheduleItem[];
	total: number;
	row: (item: ScheduleItem) => ReactNode;
}) {
	const t = useT();
	if (!items.length)
		return <p className="v2-cap-empty">{t(total ? "schedule.v2.noMatch" : "schedule.v2.listEmpty")}</p>;
	const active = items.filter((item) => item.entry.enabled);
	const paused = items.filter((item) => !item.entry.enabled);
	return (
		<>
			{active.length > 0 && <SectionLabel label={t("schedule.v2.groupActive")} count={active.length} />}
			{active.map(row)}
			{paused.length > 0 && <SectionLabel label={t("schedule.v2.groupPaused")} count={paused.length} />}
			{paused.map(row)}
		</>
	);
}
