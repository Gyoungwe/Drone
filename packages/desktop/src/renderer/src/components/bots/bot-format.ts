import {
	BOT_WEEKDAYS,
	type BotRunRecord,
	type BotScheduleEntry,
	type BotSummary,
	type SubagentRunUi,
} from "@drone/shared";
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

/** 定期任务一行的人话：名称 · 节奏（暂停的加注）。 */
export function scheduleSummary(t: Translate, entry: BotScheduleEntry): string {
	return `${entry.name} · ${scheduleRhythm(t, entry)}${entry.enabled ? "" : ` ${t("bots.schedule.disabled")}`}`;
}

export function formatRunTime(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 运行索引的一条 → 现有子智能体卡片 / 对话快照组件吃的形状。索引不记任务原文与结论，
 * 这两项留空；没做成、被停下、中断都折成卡片的「出错」态，确切状态由 Bot 页自己的文字说明。
 */
export function botRunToRunUi(run: BotRunRecord): SubagentRunUi {
	return {
		key: `bot-run-${run.runId}`,
		agent: run.botName,
		status: run.status === "running" ? "running" : run.status === "done" ? "done" : "error",
		startedAt: run.startedAt,
		...(run.childSessionId ? { sessionId: run.childSessionId } : {}),
		...(run.sessionFile ? { sessionFile: run.sessionFile } : {}),
	};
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
