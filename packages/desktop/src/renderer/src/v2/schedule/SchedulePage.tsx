import type { UpcomingRun, WaitRecord } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { StreamBar } from "../settings/parts";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import "../settings/settings.css";
import "../skills/skills.css";
import { BackgroundNotice } from "./BackgroundNotice";
import { RescheduleWaitModal } from "./RescheduleWaitModal";
import type { CalendarUnit, MonthCursor } from "./ScheduleCalendar";
import { ScheduleCreateModal } from "./ScheduleCreateModal";
import { type EditorTarget, ScheduleEditor } from "./ScheduleEditor";
import { RunDetailModal } from "./ScheduleHistory";
import { PageHead, type ScheduleTab, Toolbar } from "./ScheduleParts";
import { type QuickCreateTarget, ScheduleTabBody } from "./ScheduleTabBody";
import {
	cancelWaitSchedule,
	reportScheduleFailure,
	rescheduleWaitSchedule,
	setScheduleEnabled,
	triggerWaitNowSchedule,
} from "./schedule-actions";
import {
	dayStart,
	filterHistory,
	filterItems,
	filterWaits,
	type HistoryRow,
	historyRows,
	monthGrid,
	type ScheduleItem,
} from "./schedule-model";
import { useRunNow } from "./use-run-now";
import { useScheduleData } from "./use-schedule-data";
import "./schedule.css";
import "./schedule-week.css";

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
	const [calUnit, setCalUnit] = useState<CalendarUnit>("month");
	const [query, setQuery] = useState("");
	const [botId, setBotId] = useState("");
	const [cursor, setCursor] = useState<MonthCursor>(() => {
		const d = new Date(now);
		return { year: d.getFullYear(), month: d.getMonth() };
	});
	const [selected, setSelected] = useState(() => dayStart(now));
	const [editor, setEditor] = useState<EditorTarget | null>(null);
	const [quickCreate, setQuickCreate] = useState<QuickCreateTarget | null>(null);
	const [detail, setDetail] = useState<HistoryRow | null>(null);
	return {
		tab,
		setTab,
		calUnit,
		setCalUnit,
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
		quickCreate,
		setQuickCreate,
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

function useFilteredSchedule(data: ReturnType<typeof useScheduleData>, query: string, botId: string) {
	const items = useMemo(() => filterItems(data.items, query, botId), [data.items, query, botId]);
	const waits = useMemo(() => filterWaits(data.waits, query, botId), [data.waits, query, botId]);
	const history = useMemo(
		() => filterHistory(historyRows(data.remote?.events ?? []), query, botId),
		[data.remote, query, botId],
	);
	return { items, waits, history };
}

/** 左侧导航「日程」：日历（月/周双视图 + 点击新建）/ 列表 / 运行记录。 */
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
			<div className="v2-cap-view v2-sch-view" data-testid="v2-schedule">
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
				{page.quickCreate && (
					<ScheduleCreateModal
						initialDay={page.quickCreate.day}
						initialStartTime={page.quickCreate.startTime}
						editingPlan={page.quickCreate.editingPlan}
						bots={editableBots}
						onClose={() => page.setQuickCreate(null)}
					/>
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
