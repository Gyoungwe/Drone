import { useI18nStore, useT } from "../../i18n";
import { SectionLabel } from "./ScheduleParts";
import { clock, type DayChip, dayStart } from "./schedule-model";

export interface MonthCursor {
	year: number;
	month: number;
}

export type CalendarUnit = "month" | "week";

function shiftMonth({ year, month }: MonthCursor, by: number): MonthCursor {
	const d = new Date(year, month + by, 1);
	return { year: d.getFullYear(), month: d.getMonth() };
}

function formatChipTime(chip: DayChip): string {
	const start = clock(chip.at);
	return chip.endTime ? `${start}–${chip.endTime}` : start;
}

function MonthBar({
	cursor,
	onMonth,
	onToday,
	onSwitchWeek,
}: {
	cursor: MonthCursor;
	onMonth: (next: MonthCursor) => void;
	onToday: () => void;
	onSwitchWeek?: () => void;
}) {
	const t = useT();
	const isEn = useI18nStore((s) => s.language === "en");
	return (
		<div className="v2-sch-cal-bar">
			<div className="v2-sch-cal-title">
				<span className="tabular-nums">
					{t("schedule.v2.monthTitle", { year: cursor.year, month: cursor.month + 1 })}
				</span>
				<span className="v2-cap-note">
					{isEn ? "Click any day to add a plan or bot task" : "点击任意日期新建计划或 Bot 任务"}
				</span>
			</div>
			<div className="v2-sch-cal-controls">
				{onSwitchWeek && (
					<fieldset className="v2-sch-unit-pills" aria-label={isEn ? "Calendar unit" : "日历单位"}>
						<button type="button" className="v2-sch-unit-pill" aria-pressed="true">
							{isEn ? "Month" : "月"}
						</button>
						<button
							type="button"
							className="v2-sch-unit-pill"
							aria-pressed="false"
							onClick={onSwitchWeek}
							data-testid="v2-schedule-unit-week"
						>
							{isEn ? "Week" : "周"}
						</button>
					</fieldset>
				)}
				<div className="v2-sch-cal-nav">
					<button
						type="button"
						aria-label={t("schedule.v2.prevMonth")}
						onClick={() => onMonth(shiftMonth(cursor, -1))}
					>
						‹
					</button>
					<button type="button" onClick={onToday}>
						{t("schedule.v2.today")}
					</button>
					<button
						type="button"
						aria-label={t("schedule.v2.nextMonth")}
						onClick={() => onMonth(shiftMonth(cursor, 1))}
					>
						›
					</button>
				</div>
			</div>
		</div>
	);
}

function DayCell(props: {
	day: number;
	inMonth: boolean;
	today: boolean;
	selected: boolean;
	chips: readonly DayChip[];
	onSelect: () => void;
	onQuickCreate?: () => void;
}) {
	const t = useT();
	const sorted = props.chips.toSorted((a, b) => a.at - b.at);
	const shown = sorted.slice(0, 3);
	const extra = sorted.length - shown.length;
	const cls = `v2-sch-day${props.inMonth ? "" : " is-out"}${props.selected ? " is-selected" : ""}`;
	const dateNum = new Date(props.day).getDate();
	return (
		<button
			type="button"
			className={cls}
			aria-pressed={props.selected}
			data-testid={`v2-sch-day-${dateNum}`}
			onClick={() => {
				props.onSelect();
				props.onQuickCreate?.();
			}}
		>
			<span className="v2-sch-day-head">
				<span className={`v2-sch-day-num tabular-nums${props.today ? " is-today" : ""}`}>{dateNum}</span>
				<span className="v2-sch-day-right">
					{sorted.length > 0 && <span className="v2-sch-day-count tabular-nums">{sorted.length}</span>}
					<span className="v2-sch-day-add" aria-hidden="true">
						+
					</span>
				</span>
			</span>
			{shown.map((chip) => {
				const timeText = formatChipTime(chip);
				const label = chip.title ?? chip.botName;
				return (
					<span
						key={chip.id}
						className={`v2-sch-ev is-${chip.tone}${chip.done ? " is-done" : ""}`}
						data-kind={chip.kind ?? "bot"}
						title={`${timeText} ${label}`}
					>
						<span
							className={chip.kind === "manual" ? "v2-sch-ev-manual" : "v2-sch-ev-dot"}
							aria-hidden="true"
						/>
						<span className="truncate tabular-nums">
							{timeText} {label}
						</span>
					</span>
				);
			})}
			{extra > 0 && (
				<span className="v2-sch-day-more tabular-nums">{t("schedule.v2.more", { n: extra })}</span>
			)}
		</button>
	);
}

/** 月历：细线网格（周一起头 6 行），每格按开始时间升序排列条目，点击格子直接新建该日日程。 */
export function MonthGrid(props: {
	cursor: MonthCursor;
	days: readonly number[];
	chips: ReadonlyMap<number, DayChip[]>;
	selected: number;
	now: number;
	onMonth: (next: MonthCursor) => void;
	onSelect: (day: number) => void;
	onQuickCreate?: (day: number) => void;
	onSwitchWeek?: () => void;
}) {
	const t = useT();
	const today = dayStart(props.now);
	const goToday = () => {
		const d = new Date(props.now);
		props.onMonth({ year: d.getFullYear(), month: d.getMonth() });
		props.onSelect(today);
	};
	return (
		<div className="v2-sch-cal" data-testid="v2-schedule-month-view">
			<MonthBar
				cursor={props.cursor}
				onMonth={props.onMonth}
				onToday={goToday}
				onSwitchWeek={props.onSwitchWeek}
			/>
			<div className="v2-sch-week">
				{t("schedule.v2.weekdayShort")
					.split(",")
					.map((name) => (
						<span key={name}>{name}</span>
					))}
			</div>
			<div className="v2-sch-grid">
				{props.days.map((day) => (
					<DayCell
						key={day}
						day={day}
						inMonth={new Date(day).getMonth() === props.cursor.month}
						today={day === today}
						selected={day === props.selected}
						chips={props.chips.get(day) ?? []}
						onSelect={() => props.onSelect(day)}
						onQuickCreate={props.onQuickCreate ? () => props.onQuickCreate?.(day) : undefined}
					/>
				))}
			</div>
		</div>
	);
}

/** 选中日的标题：几月几日（周几）+ 安排数 + 在此日新建。 */
export function DayHeader({ day, count, onCreate }: { day: number; count: number; onCreate: () => void }) {
	const t = useT();
	const d = new Date(day);
	const weekday = t("schedule.v2.weekdayLong").split(",")[d.getDay()] ?? "";
	return (
		<div className="v2-sch-day-title">
			<SectionLabel
				label={t("schedule.v2.dayTitle", { month: d.getMonth() + 1, day: d.getDate(), weekday })}
				count={t("schedule.v2.dayCount", { n: count })}
			/>
			<button type="button" className="v2-cap-btn is-small" onClick={onCreate}>
				{t("schedule.v2.createOnDay")}
			</button>
		</div>
	);
}
