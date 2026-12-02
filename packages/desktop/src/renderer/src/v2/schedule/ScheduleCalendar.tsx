import { useT } from "../../i18n";
import { SectionLabel } from "./ScheduleParts";
import { clock, type DayChip, dayStart } from "./schedule-model";

export interface MonthCursor {
	year: number;
	month: number;
}

function shiftMonth({ year, month }: MonthCursor, by: number): MonthCursor {
	const d = new Date(year, month + by, 1);
	return { year: d.getFullYear(), month: d.getMonth() };
}

function MonthBar({
	cursor,
	onMonth,
	onToday,
}: {
	cursor: MonthCursor;
	onMonth: (next: MonthCursor) => void;
	onToday: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-sch-cal-bar">
			<div className="v2-sch-cal-title">
				<span className="tabular-nums">
					{t("schedule.v2.monthTitle", { year: cursor.year, month: cursor.month + 1 })}
				</span>
				<span className="v2-cap-note">{t("schedule.v2.monthHint")}</span>
			</div>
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
	);
}

function DayCell(props: {
	day: number;
	inMonth: boolean;
	today: boolean;
	selected: boolean;
	chips: readonly DayChip[];
	onSelect: () => void;
}) {
	const t = useT();
	const shown = props.chips.slice(0, 2);
	const extra = props.chips.length - shown.length;
	const cls = `v2-sch-day${props.inMonth ? "" : " is-out"}${props.selected ? " is-selected" : ""}`;
	return (
		<button type="button" className={cls} aria-pressed={props.selected} onClick={props.onSelect}>
			<span className="v2-sch-day-head">
				<span className={`v2-sch-day-num tabular-nums${props.today ? " is-today" : ""}`}>
					{new Date(props.day).getDate()}
				</span>
				{props.chips.length > 0 && (
					<span className="v2-sch-day-count tabular-nums">{props.chips.length}</span>
				)}
			</span>
			{shown.map((chip) => (
				<span
					key={chip.id}
					className={`v2-sch-ev is-${chip.tone}`}
					title={`${clock(chip.at)} ${chip.botName}`}
				>
					<span className="v2-sch-ev-dot" aria-hidden="true" />
					<span className="truncate tabular-nums">
						{clock(chip.at)} {chip.botName}
					</span>
				</span>
			))}
			{extra > 0 && (
				<span className="v2-sch-day-more tabular-nums">{t("schedule.v2.more", { n: extra })}</span>
			)}
		</button>
	);
}

/** 月历：细线网格（周一起头 6 行），每格最多两条（时刻 + bot 名）+「+n 项」；点格子选中那天。 */
export function MonthGrid(props: {
	cursor: MonthCursor;
	days: readonly number[];
	chips: ReadonlyMap<number, DayChip[]>;
	selected: number;
	now: number;
	onMonth: (next: MonthCursor) => void;
	onSelect: (day: number) => void;
}) {
	const t = useT();
	const today = dayStart(props.now);
	const goToday = () => {
		const d = new Date(props.now);
		props.onMonth({ year: d.getFullYear(), month: d.getMonth() });
		props.onSelect(today);
	};
	return (
		<div className="v2-sch-cal">
			<MonthBar cursor={props.cursor} onMonth={props.onMonth} onToday={goToday} />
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
