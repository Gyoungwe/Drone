import type {
	BotScheduleEntry,
	BotSummary,
	DispatchEvent,
	RoutineScreeningInfo,
	UpcomingRun,
	WaitRecord,
} from "@drone/shared";

/** 一条日程 = 某个 bot 定义里的第 index 条例行任务（立即试跑、编辑、删除都按 botId + index 指向它）。 */
export interface ScheduleItem {
	key: string;
	botId: string;
	index: number;
	bot: BotSummary;
	entry: BotScheduleEntry;
}

export const itemKey = (botId: string, index: number) => `${botId}#${index}`;

/** 全局名册里各 bot 的日程摊平成一张表（项目里带的 bot 不进宿主的定时，不列）。 */
export function scheduleItems(bots: readonly BotSummary[]): ScheduleItem[] {
	return bots.flatMap((bot) =>
		bot.source === "project"
			? []
			: bot.schedule.map((entry, index) => ({
					key: itemKey(bot.id, index),
					botId: bot.id,
					index,
					bot,
					entry,
				})),
	);
}

const lower = (text: string) => text.toLowerCase();

/** 搜索名称 / 指令，按 bot 筛选（空串 = 全部）。 */
export function filterItems(items: readonly ScheduleItem[], query: string, botId: string): ScheduleItem[] {
	const q = lower(query.trim());
	return items.filter(
		(item) =>
			(!botId || item.botId === botId) &&
			(!q || lower(item.entry.name).includes(q) || lower(item.entry.task).includes(q)),
	);
}

/** 本地日期的 0 点（按日期比，不按 24 小时整除，夏令时那天也对）。 */
export function dayStart(at: number): number {
	const d = new Date(at);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 月历：周一起头，6 行 42 天（每格是那天 0 点）；查询窗 = 第一格 0 点到最后一格次日 0 点。 */
export function monthGrid(year: number, month: number): { days: number[]; from: number; to: number } {
	const first = new Date(year, month, 1);
	const offset = (first.getDay() + 6) % 7;
	const days = Array.from({ length: 42 }, (_, i) => new Date(year, month, 1 - offset + i).getTime());
	const to = new Date(year, month, 1 - offset + 42).getTime();
	return { days, from: days[0] ?? first.getTime(), to };
}

/** 一条日程的匹配：后端的应触发时刻只带 botId + 日程名称。 */
export const runMatches = (
	item: Pick<ScheduleItem, "botId" | "entry">,
	run: { botId: string; routineName?: string },
) => run.botId === item.botId && run.routineName === item.entry.name;

/** 下次触发（时刻表里最早的一个；暂停或停用的不算）。 */
export function nextRun(item: ScheduleItem, upcoming: readonly UpcomingRun[], now: number): number | null {
	if (!item.entry.enabled || !item.bot.enabled) return null;
	const times = upcoming.filter((run) => run.at >= now && runMatches(item, run)).map((run) => run.at);
	return times.length ? Math.min(...times) : null;
}

export type HistoryStatus =
	| "pass"
	| "issue"
	| "blocked"
	| "failed"
	| "interrupted"
	| "skipped"
	| "missed"
	| "rejected";

/** 运行记录一行：定时来源的一次结束（含试跑），开始时刻取同一任务的 started。 */
export interface HistoryRow {
	id: string;
	botId: string;
	botName: string;
	routineName: string;
	goal: string;
	at: number;
	startedAt: number | null;
	status: HistoryStatus;
	summary: string;
	handoffId?: string;
	manual: boolean;
	screening?: RoutineScreeningInfo;
}

const ENDINGS = new Set(["completed", "failed", "interrupted", "skipped", "missed", "rejected"]);

function statusOf(event: DispatchEvent): HistoryStatus {
	if (event.kind === "completed") return event.verdict ?? "pass";
	return event.kind as HistoryStatus;
}

/** 留痕（新到旧）→ 运行记录：只要定时来源的结束行，摘要优先回报，其次原因，再次要做的事。 */
export function historyRows(events: readonly DispatchEvent[]): HistoryRow[] {
	const started = new Map<string, number>();
	const startedScreening = new Map<string, RoutineScreeningInfo>();
	for (const event of events) {
		if (event.kind === "started" && event.taskId) {
			started.set(event.taskId, event.at);
			if (event.screening) startedScreening.set(event.taskId, event.screening);
		}
	}
	return events
		.filter((event) => event.source === "schedule" && ENDINGS.has(event.kind))
		.map((event) => {
			const screening = event.screening ?? (event.taskId ? startedScreening.get(event.taskId) : undefined);
			return {
				id: `${event.seq}`,
				botId: event.botId,
				botName: event.botName,
				routineName: event.routineName ?? "",
				goal: event.goal,
				at: event.at,
				startedAt: event.taskId ? (started.get(event.taskId) ?? null) : null,
				status: statusOf(event),
				summary: event.summary || event.reason || event.goal,
				...(event.handoffId ? { handoffId: event.handoffId } : {}),
				...(screening ? { screening } : {}),
				manual: event.triggerId.includes("@manual-"),
			};
		});
}

/** 运行记录的搜索与按 bot 筛选（与日程表同一套条件）。 */
export function filterHistory(rows: readonly HistoryRow[], query: string, botId: string): HistoryRow[] {
	const q = lower(query.trim());
	return rows.filter(
		(row) =>
			(!botId || row.botId === botId) &&
			(!q ||
				lower(row.routineName).includes(q) ||
				lower(row.goal).includes(q) ||
				lower(row.summary).includes(q)),
	);
}

/** 月历/周历一格里的一次：过去的是实际运行（按结果着色），从现在起是应触发时刻，或手动计划事项。 */
export interface DayChip {
	id: string;
	at: number;
	endTime?: string;
	botId: string;
	botName: string;
	routineName?: string;
	title?: string;
	tone: "ok" | "warn" | "plan" | "manual";
	kind?: "bot" | "manual";
	done?: boolean;
	planId?: string;
}

/** 解析 bot_wait 截止时刻（毫秒）；无截止或非法返回 null。 */
export function waitDeadlineMs(wait: WaitRecord): number | null {
	if (!wait.deadlineAt) return null;
	const ms = Date.parse(wait.deadlineAt);
	return Number.isFinite(ms) ? ms : null;
}

/** 过滤待触发的 bot_wait：仅保留 armed，按 botId 与搜索词（提示词 / 事件主题 / 目录）过滤。 */
export function filterWaits(waits: readonly WaitRecord[], query: string, botId: string): WaitRecord[] {
	const q = lower(query.trim());
	return waits.filter(
		(wait) =>
			wait.status === "armed" &&
			(!botId || wait.botId === botId) &&
			(!q ||
				lower(wait.prompt).includes(q) ||
				(wait.eventTopic ? lower(wait.eventTopic).includes(q) : false) ||
				(wait.projectDir ? lower(wait.projectDir).includes(q) : false)),
	);
}

/** 某天落在该格的 armed bot_wait：有 deadlineAt 按截止日落格，纯事件等待落在今天。 */
export function waitsOnDay(waits: readonly WaitRecord[], day: number, now: number): WaitRecord[] {
	const today = dayStart(now);
	return waits.filter((wait) => {
		if (wait.status !== "armed") return false;
		const due = waitDeadlineMs(wait);
		return due !== null ? dayStart(due) === day : day === today;
	});
}

/**
 * 每天的格子内容：运行记录按结束时刻落格；应触发时刻只取现在以后、且属于（筛选后）日程表的；
 * 待触发的 bot_wait 按截止日（纯事件等待落今天）合流进月历。同一天按时刻排序。
 */
export function dayChips(
	items: readonly ScheduleItem[],
	upcoming: readonly UpcomingRun[],
	history: readonly HistoryRow[],
	now: number,
	waits: readonly WaitRecord[] = [],
	bots: readonly BotSummary[] = [],
): Map<number, DayChip[]> {
	const botNames = new Map(bots.map((bot) => [bot.id, bot.name]));
	const chips: DayChip[] = [
		...history.map((row) => ({
			id: `h${row.id}`,
			at: row.at,
			botId: row.botId,
			botName: row.botName,
			routineName: row.routineName,
			tone: warnStatus(row.status) ? ("warn" as const) : ("ok" as const),
			kind: "bot" as const,
		})),
		...upcoming
			.filter((run) => run.at >= now && items.some((item) => runMatches(item, run)))
			.map((run) => ({
				id: `u${run.routineId}@${run.at}`,
				at: run.at,
				botId: run.botId,
				botName: run.botName,
				routineName: run.routineName,
				tone: "plan" as const,
				kind: "bot" as const,
			})),
		...waits
			.filter((wait) => wait.status === "armed")
			.map((wait) => ({
				id: `w${wait.id}`,
				at: waitDeadlineMs(wait) ?? now,
				botId: wait.botId,
				botName: botNames.get(wait.botId) ?? wait.botId,
				tone: "plan" as const,
				kind: "bot" as const,
			})),
	];
	const byDay = new Map<number, DayChip[]>();
	for (const chip of chips.sort((a, b) => a.at - b.at)) {
		const key = dayStart(chip.at);
		byDay.set(key, [...(byDay.get(key) ?? []), chip]);
	}
	return byDay;
}

/** 某天有应触发时刻的日程（选中日的列表）。 */
export function itemsOnDay(
	items: readonly ScheduleItem[],
	upcoming: readonly UpcomingRun[],
	day: number,
	now: number,
) {
	const runs = upcoming.filter((run) => run.at >= now && dayStart(run.at) === day);
	return items.filter((item) => runs.some((run) => runMatches(item, run)));
}

/** 「等你定」一类的状态用警示色。 */
export const warnStatus = (status: HistoryStatus) => status !== "pass" && status !== "skipped";

export const clock = (at: number) => {
	const d = new Date(at);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** 「12-02 08:30」：运行记录与下次触发的短时刻。今天只写时刻。 */
export function shortWhen(at: number, now: number): string {
	if (dayStart(at) === dayStart(now)) return clock(at);
	const d = new Date(at);
	return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${clock(at)}`;
}

/** 「14s」「3m 20s」「1h 5m」：用时。 */
export function duration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
	return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
