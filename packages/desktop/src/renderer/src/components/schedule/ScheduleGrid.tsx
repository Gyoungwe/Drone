import type { KeyboardEvent } from "react";
import { useI18nStore, useT } from "../../i18n";
import { BotAvatar, resolveBotAvatar } from "../bots/BotAvatar";
import { cleanBotText } from "../bots/BotText";
import { clockText, dayIndex, type ScheduleCell } from "./use-schedule";

const NAME_MAX = 40;
const short = (text: string, max = NAME_MAX) => {
	const clean = cleanBotText(text, true);
	return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

const EMPTY_WEEK_TIMES = ["09:00", "12:00", "15:00", "18:00"];

/** 行 = 这一周出现过的时刻（HH:MM，升序）；列 = 周一到周日。 */
function layout(cells: readonly ScheduleCell[], days: readonly number[]) {
	const used = [...new Set(cells.map((cell) => clockText(cell.run.at)))].sort();
	// 没有任何任务时仍画出日历骨架，而不是留白。
	const times = used.length ? used : EMPTY_WEEK_TIMES;
	const at = (time: string, day: number) =>
		cells.filter((cell) => clockText(cell.run.at) === time && dayIndex(cell.run.at, days) === day);
	return { times, at };
}

function dayLabel(day: number, language: string): string {
	return new Date(day).toLocaleDateString(language === "zh" ? "zh-CN" : "en-US", {
		weekday: "short",
		month: "numeric",
		day: "numeric",
	});
}

function CellButton({
	cell,
	now,
	onOpen,
}: {
	cell: ScheduleCell;
	now: number;
	onOpen: (botId: string) => void;
}) {
	const t = useT();
	const { run, bot, entry } = cell;
	const past = run.at < now;
	const botName = short(bot?.name ?? run.botName);
	const name = short(run.routineName);
	const time = clockText(run.at);
	const task = entry ? cleanBotText(entry.task, true).slice(0, 300) : "";
	return (
		<button
			type="button"
			data-schedule-cell=""
			data-past={past ? "" : undefined}
			className={`flex w-full min-w-0 items-center gap-2 rounded-md border px-2 py-1 text-left text-[11px] hover:border-border-strong hover:bg-hover ${
				past ? "border-transparent bg-hover/60 text-ink-faint" : "border-dashed border-border text-ink-2"
			}`}
			aria-label={
				past
					? `${t("schedule.cell", { bot: botName, name, time })} · ${t("schedule.past")}`
					: t("schedule.cell", { bot: botName, name, time })
			}
			title={task || undefined}
			onClick={() => onOpen(run.botId)}
		>
			<BotAvatar kind={resolveBotAvatar(bot?.avatar, bot?.name ?? run.botName)} size={24} />
			<span className="min-w-0 flex-1">
				<span className="block truncate font-medium">{name}</span>
				<span className="block truncate text-ink-faint">
					{botName} · {time}
				</span>
			</span>
		</button>
	);
}

/** 方向键在格子间移动焦点（同一列上下、同一行左右），只在格内按钮之间跳。 */
function moveFocus(event: KeyboardEvent<HTMLTableElement>) {
	const keys: Record<string, [number, number]> = {
		ArrowUp: [-1, 0],
		ArrowDown: [1, 0],
		ArrowLeft: [0, -1],
		ArrowRight: [0, 1],
	};
	const step = keys[event.key];
	const cell = (event.target as HTMLElement).closest("td");
	const row = cell?.parentElement;
	if (!step || !cell || !row) return;
	const rows = [...event.currentTarget.querySelectorAll("tbody tr")];
	const r = rows.indexOf(row) + step[0];
	const c = [...row.children].indexOf(cell) + step[1];
	const target = rows[r]?.children[c]?.querySelector<HTMLElement>("button[data-schedule-cell]");
	if (!target) return;
	event.preventDefault();
	target.focus();
}

/** 日程周历：只读网格，每格写 bot、做什么、时刻；时刻全部来自后端给的字段。 */
export function ScheduleGrid({
	cells,
	days,
	now,
	onOpen,
}: {
	cells: readonly ScheduleCell[];
	days: readonly number[];
	now: number;
	onOpen: (botId: string) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const { times, at } = layout(cells, days);
	return (
		<div className="overflow-x-auto rounded-xl border border-border bg-surface">
			<table className="w-full min-w-[760px] table-fixed border-collapse text-[12px]" onKeyDown={moveFocus}>
				<thead>
					<tr className="border-b border-border text-ink-faint">
						<th scope="col" className="w-16 px-2 py-2 text-left font-normal">
							{t("schedule.time")}
						</th>
						{days.map((day) => (
							<th key={day} scope="col" className="px-1 py-2 font-medium">
								{dayLabel(day, language)}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{times.map((time) => (
						<tr key={time} className="border-b border-border/60 last:border-b-0">
							<th scope="row" className="px-2 py-2 text-left align-top font-mono font-normal text-ink-faint">
								{time}
							</th>
							{days.map((day, index) => (
								<td key={day} className="space-y-1 border-l border-border/40 p-1 align-top">
									{at(time, index).map((cell) => (
										<CellButton
											key={`${cell.run.routineId}@${cell.run.at}`}
											cell={cell}
											now={now}
											onOpen={onOpen}
										/>
									))}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
