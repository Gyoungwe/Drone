import { BOT_INTERVAL_HOURS, BOT_WEEKDAYS, type BotScheduleEntry, type BotSummary } from "@drone/shared";
import { useEffect, useMemo } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { cleanSchedule } from "../../components/bots/BotScheduleEditor";
import { useT } from "../../i18n";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { Segmented, Select } from "../primitives";

type Patch = (next: Partial<BotScheduleEntry>) => void;
type Frequency = BotScheduleEntry["frequency"];
const FREQUENCIES: readonly Frequency[] = ["daily", "weekly", "hourly", "monthly"];
const baseName = (path: string) => path.split(/[\\/]/u).findLast(Boolean) ?? path;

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
			<legend className="v2-cap-label">
				<span className="v2-sch-label-text">
					{t("schedule.v2.editor.bot")}
					<span className="v2-sch-req" aria-hidden="true">
						*
					</span>
				</span>
			</legend>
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
					<span className="v2-sch-label-text">
						{entry.frequency === "hourly" ? t("schedule.v2.editor.startTime") : t("schedule.v2.editor.time")}
						<span className="v2-sch-req" aria-hidden="true">
							*
						</span>
					</span>
					<input
						type="time"
						className="v2-cap-field tabular-nums"
						required
						value={entry.time}
						onChange={(e) => onChange({ time: e.target.value })}
					/>
				</label>
				{entry.frequency === "hourly" && (
					<div className="v2-cap-label">
						{t("schedule.v2.editor.every")}
						<Select
							label={t("schedule.v2.editor.every")}
							value={String(entry.everyHours ?? 4)}
							options={BOT_INTERVAL_HOURS.map((n) => ({
								value: String(n),
								label: t("bots.schedule.everyHours", { n }),
							}))}
							onChange={(val) => onChange({ everyHours: Number(val) as BotScheduleEntry["everyHours"] })}
						/>
					</div>
				)}
				{entry.frequency === "monthly" && (
					<div className="v2-cap-label">
						{t("schedule.v2.editor.monthDay")}
						<Select
							label={t("schedule.v2.editor.monthDay")}
							value={String(entry.monthDay ?? 1)}
							options={Array.from({ length: 31 }, (_, i) => i + 1).map((n) => ({
								value: String(n),
								label: t("bots.schedule.monthDayN", { n }),
							}))}
							onChange={(val) => onChange({ monthDay: Number(val) })}
						/>
					</div>
				)}
			</div>
			{entry.frequency === "weekly" && (
				<fieldset className="v2-sch-days">
					<legend className="v2-cap-label">
						<span className="v2-sch-label-text">
							{t("schedule.v2.editor.weekdays")}
							<span className="v2-sch-req" aria-hidden="true">
								*
							</span>
						</span>
					</legend>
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
			<div className="v2-cap-label">
				{t("schedule.v2.editor.project")}
				<Select
					label={t("schedule.v2.editor.project")}
					value={entry.project ?? ""}
					options={[
						{ value: "", label: t("bots.schedule.projectNone") },
						...(!listed && entry.project
							? [
									{
										value: entry.project,
										label: t("bots.schedule.projectMissing", { name: baseName(entry.project) }),
									},
								]
							: []),
						...projects.map((project) => ({ value: project.cwd, label: project.name })),
					]}
					onChange={(val) => onChange({ project: val || undefined })}
				/>
			</div>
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
