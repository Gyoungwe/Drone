import { BOT_WEEKDAYS, type BotScheduleEntry, type BotSummary } from "@drone/shared";
import type { MessageKey } from "../../i18n";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** 定期任务的节奏：每天 07:30 / 每周 周一、周三 07:30 / 07:00 起每隔 4 小时 / 每月 1 日 09:00。 */
export function scheduleRhythm(t: Translate, entry: BotScheduleEntry): string {
	return entry.frequency === "weekly"
		? t("bots.schedule.summaryWeekly", {
				days: BOT_WEEKDAYS.filter((day) => entry.weekdays?.includes(day))
					.map((day) => t(`bots.schedule.weekday.${day}`))
					.join("、"),
				time: entry.time,
			})
		: entry.frequency === "hourly"
			? t("bots.schedule.summaryHourly", { time: entry.time, n: entry.everyHours ?? 1 })
			: entry.frequency === "monthly"
				? t("bots.schedule.summaryMonthly", { day: entry.monthDay ?? 1, time: entry.time })
				: t("bots.schedule.summaryDaily", { time: entry.time });
}

export function formatRunTime(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 自带 bot 的介绍按界面语言显示；用户改过的同名定义仍显示它自己的 description。 */
const BUILTIN_SUMMARY: Readonly<Record<string, MessageKey>> = {
	main: "bots.builtinSummary.main",
	analysis: "bots.builtinSummary.analysis",
	knowledge: "bots.builtinSummary.knowledge",
	literature: "bots.builtinSummary.literature",
	review: "bots.builtinSummary.review",
	scout: "bots.builtinSummary.scout",
};

export function botSummary(
	t: Translate,
	bot: Pick<BotSummary, "id" | "source" | "overridesBuiltin" | "description">,
): string {
	const key = bot.source === "builtin" && !bot.overridesBuiltin ? BUILTIN_SUMMARY[bot.id] : undefined;
	return key ? t(key) : bot.description;
}
