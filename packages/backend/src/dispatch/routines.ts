import { createHash } from "node:crypto";
import type { BotScheduleEntry, BotWeekday } from "@drone/shared";
import { Cron } from "croner";

/**
 * 例行任务的到点计算：全部交给 croner（时区与夏令时按它的规则：春季不存在的时刻挪到跳过后的第一刻、
 * 秋季重复的时刻只触发第一次），这里只把定义里的固定选项转成表达式。
 */
const DAY_NUMBER: Record<BotWeekday, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/**
 * 每天 = `m h * * *`；每周几 = `m h * * d,d`；每隔 n 小时（n 整除 24）= 与 time 同余的那些小时；
 * 每月第 d 天 = `m h d * *`（没有这一天的月份不触发，例如 31 日在小月、29–31 日在 2 月）。
 */
export function routinePattern(entry: BotScheduleEntry): string {
	const [hours = 0, minutes = 0] = entry.time.split(":").map(Number);
	if (entry.frequency === "weekly") {
		const days = [...new Set((entry.weekdays ?? []).map((day) => DAY_NUMBER[day]))].sort((a, b) => a - b);
		return `${minutes} ${hours} * * ${days.join(",")}`;
	}
	if (entry.frequency === "hourly") {
		const every = entry.everyHours ?? 1;
		return `${minutes} ${hours % every}-23/${every} * * *`;
	}
	if (entry.frequency === "monthly") return `${minutes} ${hours} ${entry.monthDay ?? 1} * *`;
	return `${minutes} ${hours} * * *`;
}

/** 例行任务编号：bot 编号加名字的摘要；同名的按出现次序加后缀（改名即视为新例行任务）。 */
export function routineIds(botId: string, schedule: readonly BotScheduleEntry[]): string[] {
	const seen = new Map<string, number>();
	return schedule.map((entry) => {
		const base = `${botId}.${createHash("sha256").update(entry.name).digest("hex").slice(0, 10)}`;
		const count = (seen.get(base) ?? 0) + 1;
		seen.set(base, count);
		return count === 1 ? base : `${base}-${count}`;
	});
}

function cron(entry: BotScheduleEntry, timezone: string | undefined): Cron {
	return new Cron(routinePattern(entry), { paused: true, ...(timezone ? { timezone } : {}) });
}

const DUE_SCAN_LIMIT = 1000;

/** (after, until] 之间的应触发时刻，旧到新；最多 limit 个（只用来数错过了几次，不补跑）。 */
export function dueBetween(
	entry: BotScheduleEntry,
	after: number,
	until: number,
	timezone?: string,
	limit = DUE_SCAN_LIMIT,
): number[] {
	const job = cron(entry, timezone);
	const due: number[] = [];
	let cursor = new Date(after);
	while (due.length < limit) {
		const next = job.nextRun(cursor);
		if (!next || next.getTime() > until) break;
		due.push(next.getTime());
		cursor = next;
	}
	return due;
}

/** 下一个应触发时刻（严格晚于 after）。 */
export function nextDue(entry: BotScheduleEntry, after: number, timezone?: string): number | undefined {
	return cron(entry, timezone).nextRun(new Date(after))?.getTime();
}

/** 到点算「准时」的宽限：计时器晚到这么久以内照常起；更晚的算错过。 */
export const ON_TIME_GRACE_MS = 5 * 60 * 1000;

export interface RoutinePlan {
	/** 准时的那次（照常起）。 */
	fire?: number;
	/** 错过的次数与最近一次（只记一条「错过了几次」）。 */
	missed?: { count: number; latest: number };
	/** 新的游标：处理到的最后一个应触发时刻。 */
	cursor: number;
}

/**
 * 给定游标（上次处理到的应触发时刻）与现在，决定这条例行任务：准时的照常起；更早的只记错过几次，
 * 定义里开了补跑且这次没有准时的时，补最近一次错过的。没有游标（第一次看到）时从现在起算，不追溯。
 */
export function planRoutine(
	entry: BotScheduleEntry,
	cursor: number | undefined,
	now: number,
	timezone?: string,
): RoutinePlan | undefined {
	if (cursor === undefined) return { cursor: now };
	const due = dueBetween(entry, cursor, now, timezone);
	if (!due.length) return undefined;
	const onTime = due.filter((at) => now - at <= ON_TIME_GRACE_MS);
	const late = due.filter((at) => now - at > ON_TIME_GRACE_MS);
	const fire = onTime.at(-1) ?? (entry.catchUp ? late.at(-1) : undefined);
	const latestLate = late.at(-1);
	return {
		// 数到上限（例如关机一个多月的每小时任务）时直接追到现在，不留尾巴下次再报。
		cursor: due.length >= DUE_SCAN_LIMIT ? now : (due.at(-1) ?? now),
		...(fire !== undefined ? { fire } : {}),
		...(latestLate !== undefined ? { missed: { count: late.length, latest: latestLate } } : {}),
	};
}
