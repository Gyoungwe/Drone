import type { UpcomingRun, WaitRecord } from "@drone/shared";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { BackgroundNotice } from "../../components/schedule/BackgroundNotice";
import { useT } from "../../i18n";
import { StreamBar } from "../settings/parts";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import "../settings/settings.css";
import "../skills/skills.css";
import { RescheduleWaitModal } from "./RescheduleWaitModal";
import { DayHeader, type MonthCursor, MonthGrid } from "./ScheduleCalendar";
import { type EditorTarget, ScheduleEditor } from "./ScheduleEditor";
import { HistoryItem, RunDetailModal, ScheduleHistory } from "./ScheduleHistory";
import { PageHead, type ScheduleTab, SectionLabel, Toolbar } from "./ScheduleParts";
import { type RowEnv, ScheduleRow } from "./ScheduleRow";
import {
	cancelWaitSchedule,
	reportScheduleFailure,
	rescheduleWaitSchedule,
	setScheduleEnabled,
	triggerWaitNowSchedule,
} from "./schedule-actions";
import {
	dayChips,
	dayStart,
	filterHistory,
	filterItems,
	filterWaits,
	type HistoryRow,
	historyRows,
	itemsOnDay,
	monthGrid,
	nextRun,
	runMatches,
	type ScheduleItem,
	waitsOnDay,
} from "./schedule-model";
import { useRunNow } from "./use-run-now";
import { useScheduleData } from "./use-schedule-data";
import { WaitEventCard, type WaitRowEnv } from "./WaitEventCard";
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

function useWaitControls(onDone: () => void) {
	const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
	const [triggering, setTriggering] = useState<ReadonlySet<string>>(new Set());
	const [editingWait, setEditingWait] = useState<WaitRecord | null>(null);
	const [saving, setSaving] = useState(false);

	const drop = (setter: typeof setCancelling, id: string) =>
		setter((prev) => new Set([...prev].filter((item) => item !== id)));

	const cancel = (wait: WaitRecord) => {
		setCancelling((prev) => new Set(prev).add(wait.id));
		cancelWaitSchedule(wait)
			.then((done) => done && onDone())
			.catch(reportScheduleFailure)
			.finally(() => drop(setCancelling, wait.id));
	};

	const triggerNow = (wait: WaitRecord) => {
		setTriggering((prev) => new Set(prev).add(wait.id));
		triggerWaitNowSchedule(wait)
			.then(onDone)
			.catch(reportScheduleFailure)
			.finally(() => drop(setTriggering, wait.id));
	};

	const saveReschedule = (waitId: string, deadlineAt: string) => {
		setSaving(true);
		rescheduleWaitSchedule(waitId, deadlineAt)
			.then(() => {
				setEditingWait(null);
				onDone();
			})
			.catch(reportScheduleFailure)
			.finally(() => setSaving(false));
	};

	return { cancelling, triggering, editingWait, setEditingWait, saving, cancel, triggerNow, saveReschedule };
}

/** 按搜索词与 bot 过滤：日程条目、bot_wait 等待与运行记录 */
function useFilteredSchedule(data: ReturnType<typeof useScheduleData>, query: string, botId: string) {
	const items = useMemo(() => filterItems(data.items, query, botId), [data.items, query, botId]);
	const waits = useMemo(() => filterWaits(data.waits, query, botId), [data.waits, query, botId]);
	const history = useMemo(
		() => filterHistory(historyRows(data.remote?.events ?? []), query, botId),
		[data.remote, query, botId],
	);
	return { items, waits, history };
}

/** 左侧导航「日程」（负责人设计稿 ScheduleView）：日历 / 列表 / 运行记录，日程存在各 bot 的定义里。 */
export function SchedulePage() {
	const now = useMinuteClock();
	const page = usePageState(now);
	const grid = useMemo(() => monthGrid(page.cursor.year, page.cursor.month), [page.cursor]);
	const data = useScheduleData(grid, now);
	const upcoming = data.remote?.upcoming ?? EMPTY;
	const { items, waits, history } = useFilteredSchedule(data, page.query, page.botId);
	const trial = useRunNow(data.items);
	const toggle = useToggle();
	const waitCtrl = useWaitControls(data.retry);
	const editableBots = data.bots.filter((bot) => bot.source !== "project");
	return (
		<WorkbenchShell>
			<div className="v2-cap-view" data-testid="v2-schedule">
				<div className="v2-cap-col">
					<PageHead onCreate={() => page.setEditor({ kind: "create" })} />
					<Toolbar
						tab={page.tab}
						onTab={page.setTab}
						counts={{ list: data.items.length + data.waits.length, history: history.length }}
						query={page.query}
						onQuery={page.setQuery}
						botId={page.botId}
						onBot={page.setBotId}
						bots={editableBots}
					/>
					<StreamBar active={trial.running.size > 0 || waitCtrl.triggering.size > 0 || !data.remote} />
					<BackgroundNotice bots={data.bots} />
					<ScheduleTabBody
						page={page}
						grid={grid}
						data={data}
						items={items}
						waits={waits}
						upcoming={upcoming}
						history={history}
						now={now}
						running={trial.running}
						busy={toggle.busy}
						waitEnv={{
							now,
							triggering: waitCtrl.triggering,
							cancelling: waitCtrl.cancelling,
							onTriggerNow: waitCtrl.triggerNow,
							onReschedule: waitCtrl.setEditingWait,
							onCancel: waitCtrl.cancel,
						}}
						onRun={trial.run}
						onToggle={toggle.toggle}
					/>
				</div>
				{page.editor && (
					<ScheduleEditor target={page.editor} bots={editableBots} onClose={() => page.setEditor(null)} />
				)}
				{waitCtrl.editingWait && (
					<RescheduleWaitModal
						wait={waitCtrl.editingWait}
						busy={waitCtrl.saving}
						onClose={() => waitCtrl.setEditingWait(null)}
						onSave={waitCtrl.saveReschedule}
					/>
				)}
				{page.detail && <RunDetailModal row={page.detail} onClose={() => page.setDetail(null)} />}
			</div>
		</WorkbenchShell>
	);
}

type TabBodyProps = {
	page: ReturnType<typeof usePageState>;
	grid: ReturnType<typeof monthGrid>;
	data: ReturnType<typeof useScheduleData>;
	items: readonly ScheduleItem[];
	waits: readonly WaitRecord[];
	upcoming: readonly UpcomingRun[];
	history: readonly HistoryRow[];
	now: number;
	running: ReadonlySet<string>;
	busy: ReadonlySet<string>;
	waitEnv: WaitRowEnv;
	onRun: (item: ScheduleItem) => void;
	onToggle: (item: ScheduleItem, enabled: boolean) => void;
};

function makeRenderers(props: TabBodyProps) {
	const env: RowEnv = {
		now: props.now,
		running: props.running,
		busy: props.busy,
		onRun: props.onRun,
		onEdit: (item) => props.page.setEditor({ kind: "edit", item }),
		onToggle: props.onToggle,
	};
	const row = (item: ScheduleItem) => (
		<ScheduleRow
			key={item.key}
			item={item}
			next={nextRun(item, props.upcoming, props.now)}
			last={props.history.find((h) => runMatches(item, h))}
			env={env}
		/>
	);
	const waitRow = (wait: WaitRecord) => (
		<WaitEventCard
			key={wait.id}
			wait={wait}
			bot={props.data.bots.find((bot) => bot.id === wait.botId)}
			env={props.waitEnv}
		/>
	);
	return { row, waitRow };
}

function ScheduleTabBody(props: TabBodyProps) {
	const t = useT();
	if (props.data.error) {
		return (
			<div className="v2-cap-error" role="alert">
				{t("schedule.v2.loadFailed", { detail: props.data.error })}{" "}
				<button type="button" className="v2-cap-btn is-small" onClick={props.data.retry}>
					{t("schedule.v2.retry")}
				</button>
			</div>
		);
	}
	const { row, waitRow } = makeRenderers(props);
	if (props.page.tab === "list") {
		return (
			<ListView
				items={props.items}
				waits={props.waits}
				total={props.data.items.length + props.data.waits.length}
				row={row}
				waitRow={waitRow}
			/>
		);
	}
	if (props.page.tab === "history") {
		return (
			<ScheduleHistory
				rows={props.history}
				bots={props.data.bots}
				now={props.now}
				onOpen={props.page.setDetail}
			/>
		);
	}
	return (
		<CalendarView
			page={props.page}
			grid={props.grid}
			items={props.items}
			waits={props.waits}
			upcoming={props.upcoming}
			history={props.history}
			now={props.now}
			row={row}
			waitRow={waitRow}
			bots={props.data.bots}
		/>
	);
}

function CalendarView(props: {
	page: ReturnType<typeof usePageState>;
	grid: ReturnType<typeof monthGrid>;
	items: readonly ScheduleItem[];
	waits: readonly WaitRecord[];
	upcoming: readonly UpcomingRun[];
	history: readonly HistoryRow[];
	now: number;
	row: (item: ScheduleItem) => ReactNode;
	waitRow: (wait: WaitRecord) => ReactNode;
	bots: ReturnType<typeof useScheduleData>["bots"];
}) {
	const t = useT();
	const { page, now } = props;
	const chips = useMemo(
		() => dayChips(props.items, props.upcoming, props.history, now, props.waits, props.bots),
		[props.items, props.upcoming, props.history, now, props.waits, props.bots],
	);
	const planned = itemsOnDay(props.items, props.upcoming, page.selected, now);
	const dayWaits = waitsOnDay(props.waits, page.selected, now);
	const past = props.history.filter((row) => dayStart(row.at) === page.selected);
	const totalCount = planned.length + dayWaits.length + past.length;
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
				count={totalCount}
				onCreate={() => page.setEditor({ kind: "create", day: page.selected })}
			/>
			{planned.map(props.row)}
			{dayWaits.map(props.waitRow)}
			{past.map((row) => (
				<HistoryItem
					key={row.id}
					row={row}
					bot={props.bots.find((bot) => bot.id === row.botId)}
					now={now}
					onOpen={page.setDetail}
				/>
			))}
			{totalCount === 0 && <p className="v2-cap-empty">{t("schedule.v2.dayEmpty")}</p>}
		</>
	);
}

function ListView({
	items,
	waits,
	total,
	row,
	waitRow,
}: {
	items: readonly ScheduleItem[];
	waits: readonly WaitRecord[];
	total: number;
	row: (item: ScheduleItem) => ReactNode;
	waitRow: (wait: WaitRecord) => ReactNode;
}) {
	const t = useT();
	if (!items.length && !waits.length)
		return <p className="v2-cap-empty">{t(total ? "schedule.v2.noMatch" : "schedule.v2.listEmpty")}</p>;
	const active = items.filter((item) => item.entry.enabled);
	const paused = items.filter((item) => !item.entry.enabled);
	return (
		<>
			{active.length > 0 && <SectionLabel label={t("schedule.v2.groupActive")} count={active.length} />}
			{active.map(row)}
			{waits.length > 0 && <SectionLabel label={t("schedule.v2.groupWaits")} count={waits.length} />}
			{waits.map(waitRow)}
			{paused.length > 0 && <SectionLabel label={t("schedule.v2.groupPaused")} count={paused.length} />}
			{paused.map(row)}
		</>
	);
}
