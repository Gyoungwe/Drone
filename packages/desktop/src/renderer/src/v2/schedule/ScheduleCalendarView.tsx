import type { BotSummary, UpcomingRun, WaitRecord } from "@drone/shared";
import { type ReactNode, useMemo } from "react";
import { useT } from "../../i18n";
import { ManualPlanRow } from "./ManualPlanRow";
import {
	type ManualSchedulePlan,
	mergeCalendarChips,
	parseTimeMinutes,
	planOccursOnDay,
	useManualPlansStore,
	weekDaysAround,
} from "./manual-plans";
import { type CalendarUnit, DayHeader, type MonthCursor, MonthGrid } from "./ScheduleCalendar";
import { HistoryItem } from "./ScheduleHistory";
import { ScheduleWeekTimeline } from "./ScheduleWeekTimeline";
import {
	dayChips,
	dayStart,
	type HistoryRow,
	itemsOnDay,
	type monthGrid,
	type ScheduleItem,
	waitsOnDay,
} from "./schedule-model";

export interface ScheduleCalendarViewProps {
	calUnit: CalendarUnit;
	onCalUnit: (unit: CalendarUnit) => void;
	cursor: MonthCursor;
	onCursor: (next: MonthCursor) => void;
	selected: number;
	onSelect: (day: number) => void;
	query: string;
	grid: ReturnType<typeof monthGrid>;
	items: readonly ScheduleItem[];
	waits: readonly WaitRecord[];
	upcoming: readonly UpcomingRun[];
	history: readonly HistoryRow[];
	now: number;
	row: (item: ScheduleItem) => ReactNode;
	waitRow: (wait: WaitRecord) => ReactNode;
	bots: readonly BotSummary[];
	onOpenDetail: (row: HistoryRow) => void;
	onQuickCreate: (day: number, startTime?: string) => void;
	onEditManualPlan: (plan: ManualSchedulePlan) => void;
}

function useCalendarViewData(props: ScheduleCalendarViewProps) {
	const plans = useManualPlansStore((s) => s.plans);
	const endTimes = useManualPlansStore((s) => s.endTimes);
	const toggleDone = useManualPlansStore((s) => s.toggleDone);
	const removePlan = useManualPlansStore((s) => s.removePlan);
	const weekDays = useMemo(() => weekDaysAround(props.selected), [props.selected]);
	const visibleDays = props.calUnit === "week" ? weekDays : props.grid.days;
	const baseChips = useMemo(
		() => dayChips(props.items, props.upcoming, props.history, props.now, props.waits, props.bots),
		[props.items, props.upcoming, props.history, props.now, props.waits, props.bots],
	);
	const chips = useMemo(
		() => mergeCalendarChips(baseChips, visibleDays, plans, endTimes, props.query),
		[baseChips, visibleDays, plans, endTimes, props.query],
	);
	const planned = itemsOnDay(props.items, props.upcoming, props.selected, props.now);
	const dayWaits = waitsOnDay(props.waits, props.selected, props.now);
	const past = props.history.filter((row) => dayStart(row.at) === props.selected);
	const dayManual = useMemo(
		() =>
			plans
				.filter((p) => planOccursOnDay(p, props.selected))
				.sort((a, b) => parseTimeMinutes(a.startTime) - parseTimeMinutes(b.startTime)),
		[plans, props.selected],
	);
	return {
		weekDays,
		chips,
		planned,
		dayWaits,
		past,
		dayManual,
		totalCount: planned.length + dayWaits.length + past.length + dayManual.length,
		toggleDone,
		removePlan,
	};
}

/** 日历标签页主体：支持月/周切换、Bot 日程与手动计划融合按时间排序、点击格子快速新建。 */
export function ScheduleCalendarView(props: ScheduleCalendarViewProps) {
	const t = useT();
	const d = useCalendarViewData(props);
	const shiftWeek = (deltaWeeks: number) => {
		const dt = new Date(props.selected);
		const next = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + deltaWeeks * 7);
		props.onSelect(next.getTime());
		props.onCursor({ year: next.getFullYear(), month: next.getMonth() });
	};
	const goToday = () => {
		const dt = new Date(props.now);
		props.onCursor({ year: dt.getFullYear(), month: dt.getMonth() });
		props.onSelect(dayStart(props.now));
	};
	return (
		<>
			{props.calUnit === "week" ? (
				<ScheduleWeekTimeline
					days={d.weekDays}
					chips={d.chips}
					selected={props.selected}
					now={props.now}
					onSelect={props.onSelect}
					onCreateAt={(day, startTime) => props.onQuickCreate(day, startTime)}
					onShiftWeek={shiftWeek}
					onToday={goToday}
					onSwitchMonth={() => props.onCalUnit("month")}
				/>
			) : (
				<MonthGrid
					cursor={props.cursor}
					days={props.grid.days}
					chips={d.chips}
					selected={props.selected}
					now={props.now}
					onMonth={props.onCursor}
					onSelect={props.onSelect}
					onQuickCreate={(day) => props.onQuickCreate(day)}
					onSwitchWeek={() => props.onCalUnit("week")}
				/>
			)}
			<DayHeader
				day={props.selected}
				count={d.totalCount}
				onCreate={() => props.onQuickCreate(props.selected)}
			/>
			{d.dayManual.map((plan) => (
				<ManualPlanRow
					key={plan.id}
					plan={plan}
					onToggleDone={() => d.toggleDone(plan.id)}
					onEdit={() => props.onEditManualPlan(plan)}
					onDelete={() => d.removePlan(plan.id)}
				/>
			))}
			{d.planned.map(props.row)}
			{d.dayWaits.map(props.waitRow)}
			{d.past.map((row) => (
				<HistoryItem
					key={row.id}
					row={row}
					bot={props.bots.find((bot) => bot.id === row.botId)}
					now={props.now}
					onOpen={props.onOpenDetail}
				/>
			))}
			{d.totalCount === 0 && <p className="v2-cap-empty">{t("schedule.v2.dayEmpty")}</p>}
		</>
	);
}
