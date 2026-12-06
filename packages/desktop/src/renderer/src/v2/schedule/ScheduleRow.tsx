import MarkdownRender from "markstream-react";
import { useState } from "react";
import { scheduleRhythm } from "../../components/bots/bot-format";
import { Switch } from "../../components/ui/Switch";
import { useT } from "../../i18n";
import { BotMark, StatusTag } from "./ScheduleParts";
import { type HistoryRow, type ScheduleItem, shortWhen } from "./schedule-model";
import { extractWaitTitle } from "./WaitEventCard";

const baseName = (path: string) => path.split(/[\\/]/u).findLast(Boolean) ?? path;

export interface RowEnv {
	now: number;
	/** 试跑中的日程（itemKey） */
	running: ReadonlySet<string>;
	/** 正在保存开关的日程 */
	busy: ReadonlySet<string>;
	onRun: (item: ScheduleItem) => void;
	onEdit: (item: ScheduleItem) => void;
	onToggle: (item: ScheduleItem, enabled: boolean) => void;
}

function RowMeta({
	item,
	next,
	last,
	env,
}: {
	item: ScheduleItem;
	next: number | null;
	last?: HistoryRow;
	env: RowEnv;
}) {
	const t = useT();
	const when = !item.bot.enabled
		? t("schedule.v2.botOff")
		: !item.entry.enabled
			? t("schedule.v2.paused")
			: next === null
				? t("schedule.v2.nextNone")
				: t("schedule.v2.next", { when: shortWhen(next, env.now) });
	return (
		<div className="v2-sch-meta tabular-nums">
			<span>
				{t("schedule.v2.runner")}
				<strong>{item.bot.name}</strong>
			</span>
			<span className="v2-sch-sep">·</span>
			<span>{when}</span>
			{last && (
				<>
					<span className="v2-sch-sep">·</span>
					<span>{shortWhen(last.at, env.now)}</span>
					<StatusTag status={last.status} />
				</>
			)}
		</div>
	);
}

/** 一条日程：形象 + 名称 / 节奏 / 项目胶囊 + 要做的事 + 执行者与下次；右侧试跑、编辑、开关。 */
export function ScheduleRow({
	item,
	next,
	last,
	env,
}: {
	item: ScheduleItem;
	next: number | null;
	last?: HistoryRow;
	env: RowEnv;
}) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const running = env.running.has(item.key);
	const { title: taskPreview, hasDetails } = extractWaitTitle(item.entry.task);
	return (
		<div
			className={`v2-cap-item v2-sch-row${item.entry.enabled ? "" : " is-off"}`}
			data-testid="v2-schedule-row"
		>
			<div className="v2-cap-row is-top">
				<BotMark bot={item.bot} on={item.entry.enabled && item.bot.enabled} />
				<div className="v2-cap-main">
					<div className="v2-cap-title">
						<span className="v2-cap-name">{item.entry.name}</span>
						<span className="v2-sch-chip tabular-nums">{scheduleRhythm(t, item.entry)}</span>
						<span className="v2-sch-chip" title={item.entry.project}>
							{item.entry.project ? baseName(item.entry.project) : t("schedule.v2.daily")}
						</span>
					</div>
					<p className="v2-sch-task">{hasDetails ? taskPreview : item.entry.task}</p>
					{hasDetails && (
						<>
							<button
								type="button"
								className="v2-sch-wait-toggle"
								aria-expanded={expanded}
								onClick={() => setExpanded((v) => !v)}
							>
								{t(expanded ? "schedule.v2.waitHideDetails" : "schedule.v2.waitShowDetails")}
							</button>
							{expanded && (
								<div className="v2-sch-md-body">
									<MarkdownRender
										content={item.entry.task}
										final
										fade={false}
										deferNodesUntilVisible={false}
									/>
								</div>
							)}
						</>
					)}
					<RowMeta item={item} next={next} last={last} env={env} />
				</div>
				<div className="v2-cap-actions">
					<button type="button" className="v2-cap-btn" disabled={running} onClick={() => env.onRun(item)}>
						{running ? t("schedule.v2.running") : t("schedule.v2.runNow")}
					</button>
					<button type="button" className="v2-cap-btn" onClick={() => env.onEdit(item)}>
						{t("schedule.v2.edit")}
					</button>
					<Switch
						checked={item.entry.enabled}
						disabled={env.busy.has(item.key)}
						aria-label={t("schedule.v2.toggle")}
						onCheckedChange={(on) => env.onToggle(item, on)}
					/>
				</div>
			</div>
		</div>
	);
}
