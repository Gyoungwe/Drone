import { BOT_INTERVAL_HOURS, BOT_WEEKDAYS, type BotScheduleEntry, type BotWeekday } from "@drone/shared";
import { useT } from "../../i18n";
import { inputClass } from "./form-style";
import { ScheduleWhereFields } from "./ScheduleWhereFields";

type Frequency = BotScheduleEntry["frequency"];
type Hours = (typeof BOT_INTERVAL_HOURS)[number];

const NEW_SCHEDULE: BotScheduleEntry = {
	name: "",
	task: "",
	frequency: "daily",
	time: "08:00",
	enabled: true,
};

/** 只保留当前频率需要的字段（契约不收多余字段）；在哪个项目里做、错过时补做原样带上（不改就不丢）。 */
export function cleanSchedule(entry: BotScheduleEntry): BotScheduleEntry {
	const base = {
		name: entry.name.trim(),
		task: entry.task.trim(),
		frequency: entry.frequency,
		time: entry.time,
		enabled: entry.enabled,
		...(entry.project ? { project: entry.project } : {}),
		...(entry.catchUp !== undefined ? { catchUp: entry.catchUp } : {}),
	};
	if (entry.frequency === "weekly")
		return { ...base, weekdays: entry.weekdays?.length ? entry.weekdays : ["mon"] };
	if (entry.frequency === "hourly") return { ...base, everyHours: entry.everyHours ?? 4 };
	if (entry.frequency === "monthly") return { ...base, monthDay: entry.monthDay ?? 1 };
	return base;
}

export function scheduleValid(entry: BotScheduleEntry): boolean {
	return !!entry.name.trim() && !!entry.task.trim() && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(entry.time);
}

/** 频率下拉：切换频率时按 cleanSchedule 清掉不再适用的字段 */
function FrequencyField({
	entry,
	onChange,
}: {
	entry: BotScheduleEntry;
	onChange: (next: BotScheduleEntry) => void;
}) {
	const t = useT();
	return (
		<label className="text-[11px] text-ink-faint">
			{t("bots.schedule.frequency")}
			<select
				className={inputClass}
				value={entry.frequency}
				onChange={(e) => onChange(cleanSchedule({ ...entry, frequency: e.target.value as Frequency }))}
			>
				<option value="daily">{t("bots.schedule.daily")}</option>
				<option value="weekly">{t("bots.schedule.weekly")}</option>
				<option value="hourly">{t("bots.schedule.hourly")}</option>
				<option value="monthly">{t("bots.schedule.monthly")}</option>
			</select>
		</label>
	);
}

function ScheduleRow({
	entry,
	index,
	readOnly,
	onChange,
	onRemove,
}: {
	entry: BotScheduleEntry;
	index: number;
	readOnly: boolean;
	onChange: (next: BotScheduleEntry) => void;
	onRemove: () => void;
}) {
	const t = useT();
	const patch = (next: Partial<BotScheduleEntry>) => onChange({ ...entry, ...next });
	const toggleDay = (day: BotWeekday, on: boolean) => {
		const days = new Set(entry.weekdays ?? []);
		if (on) days.add(day);
		else days.delete(day);
		patch({ weekdays: BOT_WEEKDAYS.filter((item) => days.has(item)) });
	};
	return (
		<fieldset className="rounded-lg border border-border p-2" disabled={readOnly}>
			<legend className="px-1 text-[11px] text-ink-faint">{t("bots.schedule.row", { n: index + 1 })}</legend>
			<div className="grid grid-cols-2 gap-2">
				<label className="text-[11px] text-ink-faint">
					{t("bots.schedule.name")}
					<input
						className={inputClass}
						value={entry.name}
						maxLength={80}
						onChange={(e) => patch({ name: e.target.value })}
					/>
				</label>
				<FrequencyField entry={entry} onChange={onChange} />
				<label className="col-span-2 text-[11px] text-ink-faint">
					{t("bots.schedule.task")}
					<input
						className={inputClass}
						value={entry.task}
						maxLength={2000}
						onChange={(e) => patch({ task: e.target.value })}
					/>
				</label>
				<label className="text-[11px] text-ink-faint">
					{entry.frequency === "hourly" ? t("bots.schedule.startTime") : t("bots.schedule.time")}
					<input
						type="time"
						className={inputClass}
						value={entry.time}
						onChange={(e) => patch({ time: e.target.value })}
					/>
				</label>
				{entry.frequency === "hourly" && (
					<label className="text-[11px] text-ink-faint">
						{t("bots.schedule.every")}
						<select
							className={inputClass}
							value={entry.everyHours ?? 4}
							onChange={(e) => patch({ everyHours: Number(e.target.value) as Hours })}
						>
							{BOT_INTERVAL_HOURS.map((hours) => (
								<option key={hours} value={hours}>
									{t("bots.schedule.everyHours", { n: hours })}
								</option>
							))}
						</select>
					</label>
				)}
				{entry.frequency === "monthly" && (
					<label className="text-[11px] text-ink-faint">
						{t("bots.schedule.monthDay")}
						<select
							className={inputClass}
							value={entry.monthDay ?? 1}
							onChange={(e) => patch({ monthDay: Number(e.target.value) })}
						>
							{Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
								<option key={day} value={day}>
									{t("bots.schedule.monthDayN", { n: day })}
								</option>
							))}
						</select>
					</label>
				)}
				{entry.frequency === "weekly" && (
					<fieldset className="col-span-2 flex flex-wrap gap-2 text-[12px] text-ink-2">
						<legend className="text-[11px] text-ink-faint">{t("bots.schedule.weekdays")}</legend>
						{BOT_WEEKDAYS.map((day) => (
							<label key={day} className="flex items-center gap-1">
								<input
									type="checkbox"
									checked={entry.weekdays?.includes(day) ?? false}
									onChange={(e) => toggleDay(day, e.target.checked)}
								/>
								{t(`bots.schedule.weekday.${day}`)}
							</label>
						))}
					</fieldset>
				)}
			</div>
			<ScheduleWhereFields entry={entry} onChange={patch} />
			<div className="mt-2 flex items-center gap-3 text-[12px]">
				<label className="flex items-center gap-1 text-ink-2">
					<input
						type="checkbox"
						checked={entry.enabled}
						onChange={(e) => patch({ enabled: e.target.checked })}
					/>
					{t("bots.schedule.enabled")}
				</label>
				{!readOnly && (
					<button
						type="button"
						className="ml-auto rounded px-2 text-[11px] text-err hover:bg-err/10"
						onClick={onRemove}
					>
						{t("bots.schedule.remove")}
					</button>
				)}
			</div>
		</fieldset>
	);
}

/** 定期任务：固定选项（每天 / 每周几 / 每隔几小时，加时刻），不用 cron；到点由宿主替 bot 开始工作。 */
export function BotScheduleEditor({
	value,
	onChange,
	readOnly,
}: {
	value: BotScheduleEntry[];
	onChange: (schedule: BotScheduleEntry[]) => void;
	readOnly: boolean;
}) {
	const t = useT();
	return (
		<div className="space-y-2">
			<p className="text-[11px] text-ink-faint">{t("bots.schedule.note")}</p>
			{value.length === 0 && <p className="text-[12px] text-ink-faint">{t("bots.schedule.empty")}</p>}
			{value.map((entry, index) => (
				<ScheduleRow
					// biome-ignore lint/suspicious/noArrayIndexKey: 行没有稳定 id，名字可以重复和改
					key={index}
					entry={entry}
					index={index}
					readOnly={readOnly}
					onChange={(next) => onChange(value.map((item, i) => (i === index ? next : item)))}
					onRemove={() => onChange(value.filter((_, i) => i !== index))}
				/>
			))}
			{!readOnly && (
				<button
					type="button"
					className="w-full rounded-lg border border-dashed border-border py-2 text-[12px] text-ink-dim hover:border-border-strong hover:bg-hover"
					onClick={() => onChange([...value, NEW_SCHEDULE])}
				>
					{t("bots.schedule.add")}
				</button>
			)}
		</div>
	);
}
