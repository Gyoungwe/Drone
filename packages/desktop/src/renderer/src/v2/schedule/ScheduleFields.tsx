import { BOT_INTERVAL_HOURS, BOT_WEEKDAYS, type BotScheduleEntry, type BotSummary } from "@drone/shared";
import { useEffect, useMemo } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { cleanSchedule } from "../../components/bots/BotScheduleEditor";
import { useT } from "../../i18n";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { Segmented } from "../settings/parts";

type Patch = (next: Partial<BotScheduleEntry>) => void;
type Frequency = BotScheduleEntry["frequency"];
const FREQUENCIES: readonly Frequency[] = ["daily", "weekly", "hourly", "monthly"];
const baseName = (path: string) => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

/** 执行 bot：形象 + 名字的胶囊，单选。 */
export function BotPicker({
	bots,
	value,
	onChange,
}: {
	bots: readonly BotSummary[];
	value: string;
	onChange: (id: string) => void;
}) {
	const t = useT();
	return (
		<fieldset className="v2-sch-bots">
			<legend className="v2-cap-label">{t("schedule.v2.editor.bot")}</legend>
			{bots.map((bot) => (
				<button
					key={bot.id}
					type="button"
					aria-pressed={bot.id === value}
					className={`v2-sch-bot${bot.id === value ? " is-on" : ""}`}
					onClick={() => onChange(bot.id)}
				>
					<BotAvatar kind={resolveBotAvatar(bot.avatar, bot.name)} size={24} />
					{bot.name}
				</button>
			))}
		</fieldset>
	);
}

/** 节奏：频率分段 + 时刻；每周选哪几天、每隔几小时、每月几号按频率出现。 */
export function RhythmFields({ entry, onChange }: { entry: BotScheduleEntry; onChange: Patch }) {
	const t = useT();
	const days = new Set(entry.weekdays ?? []);
	const toggleDay = (day: (typeof BOT_WEEKDAYS)[number]) => {
		if (days.has(day)) days.delete(day);
		else days.add(day);
		onChange({ weekdays: BOT_WEEKDAYS.filter((item) => days.has(item)) });
	};
	return (
		<>
			<div className="v2-cap-label">
				{t("schedule.v2.editor.frequency")}
				<Segmented
					label={t("schedule.v2.editor.frequency")}
					value={entry.frequency}
					options={FREQUENCIES.map((value) => ({ value, label: t(`bots.schedule.${value}`) }))}
					onChange={(frequency) => onChange(cleanSchedule({ ...entry, frequency }))}
				/>
			</div>
			<div className="v2-sch-form-grid">
				<label className="v2-cap-label">
					{entry.frequency === "hourly" ? t("schedule.v2.editor.startTime") : t("schedule.v2.editor.time")}
					<input
						type="time"
						className="v2-cap-field tabular-nums"
						value={entry.time}
						onChange={(e) => onChange({ time: e.target.value })}
					/>
				</label>
				{entry.frequency === "hourly" && (
					<label className="v2-cap-label">
						{t("schedule.v2.editor.every")}
						<select
							className="v2-set-select"
							value={entry.everyHours ?? 4}
							onChange={(e) =>
								onChange({ everyHours: Number(e.target.value) as BotScheduleEntry["everyHours"] })
							}
						>
							{BOT_INTERVAL_HOURS.map((n) => (
								<option key={n} value={n}>
									{t("bots.schedule.everyHours", { n })}
								</option>
							))}
						</select>
					</label>
				)}
				{entry.frequency === "monthly" && (
					<label className="v2-cap-label">
						{t("schedule.v2.editor.monthDay")}
						<select
							className="v2-set-select"
							value={entry.monthDay ?? 1}
							onChange={(e) => onChange({ monthDay: Number(e.target.value) })}
						>
							{Array.from({ length: 31 }, (_, i) => i + 1).map((n) => (
								<option key={n} value={n}>
									{t("bots.schedule.monthDayN", { n })}
								</option>
							))}
						</select>
					</label>
				)}
			</div>
			{entry.frequency === "weekly" && (
				<fieldset className="v2-sch-days">
					<legend className="v2-cap-label">{t("schedule.v2.editor.weekdays")}</legend>
					{BOT_WEEKDAYS.map((day) => (
						<button
							key={day}
							type="button"
							aria-pressed={days.has(day)}
							className={`v2-sch-bot${days.has(day) ? " is-on" : ""}`}
							onClick={() => toggleDay(day)}
						>
							{t(`bots.schedule.weekday.${day}`)}
						</button>
					))}
				</fieldset>
			)}
		</>
	);
}

/** 在哪个项目里做（不选 = 日常空间；定义里写的项目不在列表里时照旧列出）+ 错过时补做。 */
export function WhereFields({ entry, onChange }: { entry: BotScheduleEntry; onChange: Patch }) {
	const t = useT();
	const loaded = useProjectsStore((s) => s.loaded);
	const allSessions = useProjectsStore((s) => s.allSessions);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const projects = useMemo(
		() => deriveProjects({ allSessions, addedProjects }),
		[allSessions, addedProjects],
	);
	useEffect(() => {
		if (!loaded) void useProjectsStore.getState().load();
	}, [loaded]);
	const listed = !entry.project || projects.some((project) => project.cwd === entry.project);
	return (
		<div className="v2-sch-form-grid">
			<label className="v2-cap-label">
				{t("schedule.v2.editor.project")}
				<select
					className="v2-set-select"
					value={entry.project ?? ""}
					onChange={(e) => onChange({ project: e.target.value || undefined })}
				>
					<option value="">{t("bots.schedule.projectNone")}</option>
					{!listed && entry.project && (
						<option value={entry.project}>
							{t("bots.schedule.projectMissing", { name: baseName(entry.project) })}
						</option>
					)}
					{projects.map((project) => (
						<option key={project.cwd} value={project.cwd} title={project.cwd}>
							{project.name}
						</option>
					))}
				</select>
			</label>
			<label className="v2-sch-check" title={t("bots.schedule.catchUpHint")}>
				<input
					type="checkbox"
					checked={entry.catchUp === true}
					onChange={(e) => onChange({ catchUp: e.target.checked })}
				/>
				{t("schedule.v2.editor.catchUp")}
			</label>
		</div>
	);
}
