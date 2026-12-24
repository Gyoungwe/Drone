import {
	BOT_INTERVAL_HOURS,
	BOT_WEEKDAYS,
	type BotScheduleEntry,
	type BotSummary,
	type BotWeekday,
	type CatchUpItem,
	type DispatchEvent,
	type HandoffRecord,
	type BotRunRecord as SharedBotRunRecord,
} from "@drone/shared";
import { type BotHandoffRecord, type BotRunRecord, NshHostError, type ScheduleRunRecord } from "../types";

export const MAX_HISTORY_ITEMS = 8;

const WEEKDAY_ORDER = new Map<BotWeekday, number>(BOT_WEEKDAYS.map((day, idx) => [day, idx]));
const WEEKDAY_ZH: Record<BotWeekday, string> = {
	mon: "一",
	tue: "二",
	wed: "三",
	thu: "四",
	fri: "五",
	sat: "六",
	sun: "日",
};
const ZH_TO_WEEKDAY: Record<string, BotWeekday> = {
	一: "mon",
	二: "tue",
	三: "wed",
	四: "thu",
	五: "fri",
	六: "sat",
	日: "sun",
	天: "sun",
};

function parseTime(raw: string): string {
	const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw.trim());
	if (!match) throw new NshHostError("INVALID_ARGS", "时间格式无效，请使用 HH:mm（00:00–23:59）");
	return `${match[1]?.padStart(2, "0")}:${match[2]}`;
}

const sortWeekdays = (days: Iterable<BotWeekday>): BotWeekday[] =>
	[...new Set(days)].sort((a, b) => (WEEKDAY_ORDER.get(a) ?? 7) - (WEEKDAY_ORDER.get(b) ?? 7));

function parseChineseWeekdays(raw: string): BotWeekday[] {
	const compact = raw.replaceAll(/[\s,，、/周星期]+/gu, "");
	if (!compact) throw new NshHostError("INVALID_ARGS", "星期不能为空，请使用如「每周一三五 09:00」");
	const parsed: BotWeekday[] = [];
	for (const ch of compact) {
		const day = ZH_TO_WEEKDAY[ch];
		if (!day)
			throw new NshHostError(
				"INVALID_ARGS",
				`无效的星期「${ch}」，请使用一至六或日（如「每周一、三、五 09:00」）`,
			);
		parsed.push(day);
	}
	return sortWeekdays(parsed);
}

export type ParsedRhythm = Pick<
	BotScheduleEntry,
	"frequency" | "time" | "weekdays" | "everyHours" | "monthDay"
>;

export function parseRhythm(raw: string): ParsedRhythm {
	const text = typeof raw === "string" ? raw.trim() : "";
	if (!text) throw new NshHostError("INVALID_ARGS", "日程周期不能为空");
	const daily = /^(?:每天|每日|daily)\s+(\S+)$/iu.exec(text);
	if (daily?.[1]) return { frequency: "daily", time: parseTime(daily[1]) };
	const weekdays = /^(?:工作日|每个工作日|weekdays)\s+(\S+)$/iu.exec(text);
	if (weekdays?.[1])
		return {
			frequency: "weekly",
			time: parseTime(weekdays[1]),
			weekdays: ["mon", "tue", "wed", "thu", "fri"],
		};
	const weeklyZh = /^每周\s*(.+?)\s+(\S+)$/u.exec(text);
	if (weeklyZh?.[1] && weeklyZh[2])
		return { frequency: "weekly", time: parseTime(weeklyZh[2]), weekdays: parseChineseWeekdays(weeklyZh[1]) };
	const weeklyEn = /^weekly\s+([a-z,\s]+?)\s+(\S+)$/iu.exec(text);
	if (weeklyEn?.[1] && weeklyEn[2]) {
		const tokens = weeklyEn[1]
			.toLowerCase()
			.split(/[,\s]+/u)
			.filter(Boolean);
		if (!tokens.length || tokens.some((d) => !(BOT_WEEKDAYS as readonly string[]).includes(d)))
			throw new NshHostError("INVALID_ARGS", "无效的英文星期，请使用 mon/tue/wed/thu/fri/sat/sun");
		return {
			frequency: "weekly",
			time: parseTime(weeklyEn[2]),
			weekdays: sortWeekdays(tokens as BotWeekday[]),
		};
	}
	const hourlyOne = /^(?:每小时|hourly)(?:\s+(\S+))?$/iu.exec(text);
	if (hourlyOne)
		return { frequency: "hourly", everyHours: 1, time: hourlyOne[1] ? parseTime(hourlyOne[1]) : "00:00" };
	const hourlyN = /^(?:每隔?\s*(\d+)\s*小时|every\s+(\d+)\s*hours?)(?:\s+(\S+))?$/iu.exec(text);
	if (hourlyN) {
		const n = Number(hourlyN[1] ?? hourlyN[2]);
		const time = hourlyN[3] ? parseTime(hourlyN[3]) : "00:00";
		if (n === 24) return { frequency: "daily", time };
		if (!(BOT_INTERVAL_HOURS as readonly number[]).includes(n))
			throw new NshHostError("INVALID_ARGS", "每 N 小时仅支持 1、2、3、4、6、8、12 或 24 小时");
		return { frequency: "hourly", everyHours: n as BotScheduleEntry["everyHours"], time };
	}
	const monthly = /^(?:每月\s*(\d+)\s*[日号]|monthly\s+(\d+))\s+(\S+)$/iu.exec(text);
	if (monthly?.[3]) {
		const day = Number(monthly[1] ?? monthly[2]);
		if (!Number.isInteger(day) || day < 1 || day > 31)
			throw new NshHostError("INVALID_ARGS", "每月日期必须在 1 到 31 日之间");
		return { frequency: "monthly", monthDay: day, time: parseTime(monthly[3]) };
	}
	throw new NshHostError(
		"INVALID_ARGS",
		"无法识别日程周期，支持「每天 09:00」「工作日 09:00」「每周一三五 09:00」「每 4 小时」「每月 1 日 09:00」",
	);
}

export function formatRhythm(entry: BotScheduleEntry): string {
	if (entry.frequency === "weekly") {
		const ordered = sortWeekdays(entry.weekdays ?? []);
		return ordered.join(",") === "mon,tue,wed,thu,fri"
			? `工作日 ${entry.time}`
			: `每周${ordered.map((d) => WEEKDAY_ZH[d]).join("")} ${entry.time}`;
	}
	if (entry.frequency === "hourly") {
		const every = entry.everyHours ?? 1;
		const prefix = every === 1 ? "每小时" : `每 ${every} 小时`;
		return entry.time && entry.time !== "00:00" ? `${prefix} ${entry.time}` : prefix;
	}
	return entry.frequency === "monthly"
		? `每月 ${entry.monthDay ?? 1} 日 ${entry.time}`
		: `每天 ${entry.time}`;
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	const sec = Math.round(ms / 1000);
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	return sec % 60 ? `${min}m ${sec % 60}s` : `${min}m`;
}

function mapEventStatus(kind: DispatchEvent["kind"]): BotRunRecord["status"] {
	if (kind === "started") return "running";
	if (kind === "completed") return "done";
	if (kind === "skipped") return "skipped";
	return kind === "queued" || kind === "received" || kind === "awaiting-confirmation" ? "queued" : "failed";
}

function groupDispatchRuns(
	events: readonly DispatchEvent[],
	botId: string,
	botName: string,
	seen: Set<string>,
) {
	const grouped = new Map<string, DispatchEvent[]>();
	for (const ev of events) {
		if (ev.botId !== botId) continue;
		const key = ev.taskId || `${ev.triggerId}:${ev.seq}`;
		if (seen.has(key)) continue;
		const bucket = grouped.get(key) ?? [];
		bucket.push(ev);
		grouped.set(key, bucket);
	}
	const out: Array<{ ts: number; record: BotRunRecord }> = [];
	for (const [id, group] of grouped) {
		group.sort((a, b) => a.at - b.at);
		const last = group.at(-1);
		const startedEv = group.find((e) => e.kind === "started") ?? group[0];
		if (!startedEv || !last) continue;
		const status = mapEventStatus(last.kind);
		const finishedAt = status === "done" || status === "failed" || status === "skipped" ? last.at : undefined;
		const durationMs = finishedAt !== undefined ? Math.max(0, finishedAt - startedEv.at) : undefined;
		const title = last.routineName?.trim() || last.goal?.trim() || botName;
		const projectDir = [...group]
			.reverse()
			.find((e) => typeof e.project === "string" && e.project.trim())
			?.project?.trim();
		out.push({
			ts: startedEv.at,
			record: {
				id,
				title,
				taskTitle: title,
				status,
				...(projectDir ? { projectDir } : {}),
				startedAt: new Date(startedEv.at).toISOString(),
				...(finishedAt !== undefined ? { finishedAt: new Date(finishedAt).toISOString() } : {}),
				...(durationMs !== undefined ? { durationMs, durationText: formatDuration(durationMs) } : {}),
				...(last.summary || last.reason ? { summary: last.summary || last.reason } : {}),
			},
		});
	}
	return out;
}

export function hydrateBotRuns(
	runs: readonly SharedBotRunRecord[],
	events: readonly DispatchEvent[],
	botId: string,
	botName: string,
	limit = MAX_HISTORY_ITEMS,
): BotRunRecord[] {
	const seen = new Set<string>();
	const items: Array<{ ts: number; record: BotRunRecord }> = [];
	for (const run of runs) {
		if (run.botId !== botId) continue;
		seen.add(run.runId);
		const title = run.task?.trim() || run.summary?.trim() || botName;
		const durationMs = run.endedAt !== undefined ? Math.max(0, run.endedAt - run.startedAt) : undefined;
		const projectDir =
			typeof run.projectDir === "string" && run.projectDir.trim() ? run.projectDir.trim() : undefined;
		items.push({
			ts: run.startedAt,
			record: {
				id: run.runId,
				title,
				taskTitle: title,
				status: run.status === "running" ? "running" : run.status === "done" ? "done" : "failed",
				...(projectDir ? { projectDir } : {}),
				startedAt: new Date(run.startedAt).toISOString(),
				...(run.endedAt !== undefined ? { finishedAt: new Date(run.endedAt).toISOString() } : {}),
				...(durationMs !== undefined ? { durationMs, durationText: formatDuration(durationMs) } : {}),
				...(run.summary ? { summary: run.summary } : {}),
			},
		});
	}
	items.push(...groupDispatchRuns(events, botId, botName, seen));
	return items
		.sort((a, b) => b.ts - a.ts)
		.slice(0, limit)
		.map((i) => i.record);
}

export function hydrateBotHandoffs(
	allHandoffs: readonly HandoffRecord[],
	botId: string,
	nameById: ReadonlyMap<string, string>,
	limit = MAX_HISTORY_ITEMS,
): { handoffs: BotHandoffRecord[]; handoffSummary?: string } {
	const items: Array<{ ts: number; record: BotHandoffRecord }> = [];
	for (const h of allHandoffs) {
		const isIn = h.toBotId === botId;
		if (!isIn && h.fromBotId !== botId) continue;
		const direction: "in" | "out" = isIn ? "in" : "out";
		const peerBotId = direction === "in" ? (h.fromBotId ?? undefined) : h.toBotId;
		const peerName =
			(peerBotId ? nameById.get(peerBotId) : undefined) ??
			(direction === "out" ? h.toBotName : peerBotId) ??
			"main";
		const ts = h.updatedAt || h.createdAt;
		const updatedAt = new Date(ts).toISOString();
		const title = h.brief?.goal?.trim() || h.task?.trim() || h.handoffId;
		const summary = h.report?.summary?.trim() || undefined;
		const status = h.handled ? "handled" : (h.report?.verdict ?? "pending");
		const projectDir =
			typeof h.projectDir === "string" && h.projectDir.trim() ? h.projectDir.trim() : undefined;
		items.push({
			ts,
			record: {
				id: h.handoffId,
				...(peerBotId ? { peerBotId } : {}),
				peerName,
				direction,
				title,
				status,
				...(projectDir ? { projectDir } : {}),
				...(summary ? { summary } : {}),
				updatedAt,
				toBotId: h.toBotId,
				at: updatedAt,
			},
		});
	}
	const handoffs = items
		.sort((a, b) => b.ts - a.ts)
		.slice(0, limit)
		.map((i) => i.record);
	const latest = handoffs[0];
	const handoffSummary = latest
		? `${latest.peerName} · ${(latest.summary || latest.title).slice(0, 140)}`
		: undefined;
	return { handoffs, ...(handoffSummary ? { handoffSummary } : {}) };
}

export function resolveBotStatus(
	bot: BotSummary,
	runs: readonly BotRunRecord[],
	handoffs: readonly BotHandoffRecord[],
	waiting: readonly CatchUpItem[],
): { status: "idle" | "running" | "blocked"; progressText: string } {
	const running = runs.find((r) => r.status === "running");
	if (bot.working || running) return { status: "running", progressText: running?.title ?? "" };
	const wait = waiting.find((w) => w.botId === bot.id);
	if (bot.approval === "pending" || wait || handoffs[0]?.status === "blocked") {
		return {
			status: "blocked",
			progressText: wait?.reason || wait?.summary || wait?.goal || handoffs[0]?.summary || "",
		};
	}
	return { status: "idle", progressText: "" };
}

export function hydrateScheduleRuns(
	events: readonly DispatchEvent[],
	botId: string,
	routineId: string,
	routineName: string,
	limit = MAX_HISTORY_ITEMS,
): ScheduleRunRecord[] {
	const grouped = new Map<string, DispatchEvent[]>();
	for (const ev of events) {
		if (ev.source !== "schedule" || ev.botId !== botId) continue;
		if (!(routineId && ev.triggerId.startsWith(`${routineId}@`)) && ev.routineName !== routineName) continue;
		const key = ev.taskId || ev.triggerId || String(ev.seq);
		const bucket = grouped.get(key) ?? [];
		bucket.push(ev);
		grouped.set(key, bucket);
	}
	const rows: Array<{ ts: number; record: ScheduleRunRecord }> = [];
	for (const [id, group] of grouped) {
		group.sort((a, b) => a.at - b.at);
		const last = group.at(-1);
		const startedEv = group.find((e) => e.kind === "started") ?? group[0];
		if (!startedEv || !last) continue;
		const isSkipped = last.kind === "skipped";
		const isFailed =
			!isSkipped && (["failed", "interrupted", "rejected"].includes(last.kind) || last.verdict === "blocked");
		const outcome: ScheduleRunRecord["outcome"] = isSkipped
			? "skipped"
			: isFailed
				? "failed"
				: last.kind === "completed"
					? "passed"
					: "running";
		const projectDir = [...group]
			.reverse()
			.find((e) => typeof e.project === "string" && e.project.trim())
			?.project?.trim();
		const durationMs = outcome !== "running" ? Math.max(0, last.at - startedEv.at) : undefined;
		const handoffId = [...group].reverse().find((e) => e.handoffId)?.handoffId;
		rows.push({
			ts: startedEv.at,
			record: {
				id,
				startedAt: new Date(startedEv.at).toISOString(),
				...(outcome !== "running" ? { finishedAt: new Date(last.at).toISOString() } : {}),
				outcome,
				...(projectDir ? { projectDir } : {}),
				...(last.summary || last.reason ? { summary: last.summary || last.reason } : {}),
				...(handoffId ? { handoffId } : {}),
				...(durationMs !== undefined ? { durationMs } : {}),
			},
		});
	}
	return rows
		.sort((a, b) => b.ts - a.ts)
		.slice(0, limit)
		.map((r) => r.record);
}
