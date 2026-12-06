import { useI18nStore, useT } from "../../i18n";
import { parseTimeMinutes } from "./manual-plans";
import { clock, type DayChip, dayStart } from "./schedule-model";

const HOURS = Array.from({ length: 15 }, (_, i) => i + 8); // 08:00 – 22:00

export interface ScheduleWeekTimelineProps {
	days: readonly number[];
	chips: ReadonlyMap<number, DayChip[]>;
	selected: number;
	now: number;
	onSelect: (day: number) => void;
	onCreateAt: (day: number, startTime: string) => void;
	onShiftWeek: (deltaWeeks: number) => void;
	onToday: () => void;
	onSwitchMonth: () => void;
}

function formatWeekRange(days: readonly number[], isEn: boolean): string {
	const first = days[0];
	const last = days.at(-1);
	if (first === undefined || last === undefined) return "";
	const a = new Date(first);
	const b = new Date(last);
	if (isEn) {
		return `${a.getFullYear()}-${String(a.getMonth() + 1).padStart(2, "0")}-${String(a.getDate()).padStart(2, "0")} – ${String(b.getMonth() + 1).padStart(2, "0")}-${String(b.getDate()).padStart(2, "0")}`;
	}
	return `${a.getFullYear()} 年 ${a.getMonth() + 1} 月 ${a.getDate()} 日 – ${b.getMonth() + 1} 月 ${b.getDate()} 日`;
}

function chipHourBucket(chip: DayChip): number {
	const d = new Date(chip.at);
	const h = d.getHours();
	if (h < 8) return -1;
	if (h > 22) return 22;
	return h;
}

function chipTimeLabel(chip: DayChip): string {
	const start = clock(chip.at);
	return chip.endTime ? `${start}–${chip.endTime}` : start;
}

function WeekTimelineHeader(props: {
	days: readonly number[];
	isEn: boolean;
	todayLabel: string;
	onSwitchMonth: () => void;
	onShiftWeek: (delta: number) => void;
	onToday: () => void;
}) {
	return (
		<div className="v2-sch-cal-bar">
			<div className="v2-sch-cal-title">
				<span className="tabular-nums">{formatWeekRange(props.days, props.isEn)}</span>
				<span className="v2-cap-note">
					{props.isEn ? "Click any time slot to add a plan or bot task" : "点击任意时间段新建计划或 Bot 任务"}
				</span>
			</div>
			<div className="v2-sch-cal-controls">
				<fieldset className="v2-sch-unit-pills" aria-label={props.isEn ? "Calendar unit" : "日历单位"}>
					<button
						type="button"
						className="v2-sch-unit-pill"
						aria-pressed="false"
						onClick={props.onSwitchMonth}
					>
						{props.isEn ? "Month" : "月"}
					</button>
					<button type="button" className="v2-sch-unit-pill" aria-pressed="true">
						{props.isEn ? "Week" : "周"}
					</button>
				</fieldset>
				<div className="v2-sch-cal-nav">
					<button
						type="button"
						aria-label={props.isEn ? "Previous week" : "上一周"}
						onClick={() => props.onShiftWeek(-1)}
					>
						‹
					</button>
					<button type="button" onClick={props.onToday}>
						{props.todayLabel}
					</button>
					<button
						type="button"
						aria-label={props.isEn ? "Next week" : "下一周"}
						onClick={() => props.onShiftWeek(1)}
					>
						›
					</button>
				</div>
			</div>
		</div>
	);
}

function WeekHourRow(props: {
	hour: number;
	days: readonly number[];
	chips: ReadonlyMap<number, DayChip[]>;
	onSelect: (day: number) => void;
	onCreateAt: (day: number, startTime: string) => void;
}) {
	const hh = `${String(props.hour).padStart(2, "0")}:00`;
	return (
		<div className="v2-sch-wk-row-wrap">
			<div className="v2-sch-wk-time tabular-nums">{hh}</div>
			{props.days.map((day) => {
				const list = (props.chips.get(day) ?? [])
					.filter((c) => chipHourBucket(c) === props.hour)
					.sort((a, b) => a.at - b.at);
				return (
					<button
						key={`${day}-${props.hour}`}
						type="button"
						className="v2-sch-wk-slot"
						data-testid={`v2-sch-wk-slot-${props.hour}`}
						onClick={() => {
							props.onSelect(day);
							props.onCreateAt(day, hh);
						}}
					>
						{list.map((chip) => {
							const spanMins = chip.endTime
								? Math.max(30, parseTimeMinutes(chip.endTime) - parseTimeMinutes(clock(chip.at)))
								: 30;
							return (
								<span
									key={chip.id}
									className={`v2-sch-wk-card is-${chip.tone}`}
									data-kind={chip.kind ?? "bot"}
									style={{ minHeight: `${Math.min(72, Math.max(22, Math.round(spanMins * 0.45)))}px` }}
									title={`${chipTimeLabel(chip)} ${chip.title ?? chip.botName}`}
								>
									<span className={chip.kind === "manual" ? "v2-sch-ev-manual" : "v2-sch-ev-dot"} />
									<span className="truncate tabular-nums">
										{chipTimeLabel(chip)} {chip.title ?? chip.botName}
									</span>
								</span>
							);
						})}
					</button>
				);
			})}
		</div>
	);
}

/** 周视图时间轴：周一至周日 7 列 + 左侧 08:00–22:00 时间刻度，按起止时间纵向排列，点击任意槽新建日程。 */
export function ScheduleWeekTimeline(props: ScheduleWeekTimelineProps) {
	const t = useT();
	const isEn = useI18nStore((s) => s.language === "en");
	const today = dayStart(props.now);
	const weekdays = t("schedule.v2.weekdayShort").split(",");
	return (
		<div className="v2-sch-cal v2-sch-week-cal" data-testid="v2-schedule-week-view">
			<WeekTimelineHeader
				days={props.days}
				isEn={isEn}
				todayLabel={t("schedule.v2.today")}
				onSwitchMonth={props.onSwitchMonth}
				onShiftWeek={props.onShiftWeek}
				onToday={props.onToday}
			/>
			<div className="v2-sch-wk-grid">
				<div className="v2-sch-wk-corner">{isEn ? "Time" : "时间"}</div>
				{props.days.map((day, idx) => {
					const d = new Date(day);
					return (
						<button
							key={day}
							type="button"
							className={`v2-sch-wk-head${day === props.selected ? " is-selected" : ""}`}
							onClick={() => props.onSelect(day)}
						>
							<span>{weekdays[idx] ?? ""}</span>
							<span className={`v2-sch-day-num tabular-nums${day === today ? " is-today" : ""}`}>
								{d.getMonth() + 1}/{d.getDate()}
							</span>
						</button>
					);
				})}
				<div className="v2-sch-wk-time">{isEn ? "Early" : "早间/全天"}</div>
				{props.days.map((day) => {
					const early = (props.chips.get(day) ?? []).filter((c) => chipHourBucket(c) === -1);
					return (
						<button
							key={`early-${day}`}
							type="button"
							className="v2-sch-wk-slot"
							onClick={() => {
								props.onSelect(day);
								props.onCreateAt(day, "07:30");
							}}
						>
							{early.map((chip) => (
								<span key={chip.id} className={`v2-sch-ev is-${chip.tone}`}>
									<span className={chip.kind === "manual" ? "v2-sch-ev-manual" : "v2-sch-ev-dot"} />
									<span className="truncate tabular-nums">
										{chipTimeLabel(chip)} {chip.title ?? chip.botName}
									</span>
								</span>
							))}
						</button>
					);
				})}
				{HOURS.map((hour) => (
					<WeekHourRow
						key={hour}
						hour={hour}
						days={props.days}
						chips={props.chips}
						onSelect={props.onSelect}
						onCreateAt={props.onCreateAt}
					/>
				))}
			</div>
		</div>
	);
}
