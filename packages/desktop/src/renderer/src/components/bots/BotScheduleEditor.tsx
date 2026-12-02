import type { BotScheduleEntry } from "@drone/shared";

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
