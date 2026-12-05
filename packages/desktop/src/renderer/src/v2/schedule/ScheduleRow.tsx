import type { BotSummary, WaitRecord } from "@drone/shared";
import { scheduleRhythm } from "../../components/bots/bot-format";
import { Switch } from "../../components/ui/Switch";
import { useT } from "../../i18n";
import { BotMark, StatusTag } from "./ScheduleParts";
import { type HistoryRow, type ScheduleItem, shortWhen, waitDeadlineMs } from "./schedule-model";

const baseName = (path: string) => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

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
	const running = env.running.has(item.key);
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
					<p className="v2-sch-task">{item.entry.task}</p>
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

/** 一条待触发的 bot_wait（一次性定时或事件等待）：带徽章、绑定 Bot、项目目录与一键取消。 */
export function WaitRow({
	wait,
	bot,
	now,
	cancelling,
	onCancel,
}: {
	wait: WaitRecord;
	bot?: BotSummary;
	now: number;
	cancelling: boolean;
	onCancel: (wait: WaitRecord) => void;
}) {
	const t = useT();
	const due = waitDeadlineMs(wait);
	const badgeKey = wait.eventTopic ? "schedule.v2.waitEvent" : "schedule.v2.waitOneShot";
	return (
		<div className="v2-cap-item v2-sch-row" data-testid="v2-schedule-wait-row">
			<div className="v2-cap-row is-top">
				{bot && <BotMark bot={bot} on={bot.enabled} />}
				<div className="v2-cap-main">
					<div className="v2-cap-title">
						<span className="v2-cap-name">{wait.prompt}</span>
						<span className="v2-sch-chip">{t(badgeKey)}</span>
						<span className="v2-sch-chip" title={wait.projectDir}>
							{wait.projectDir ? baseName(wait.projectDir) : t("schedule.v2.daily")}
						</span>
					</div>
					<div className="v2-sch-meta tabular-nums">
						<span>
							{t("schedule.v2.runner")}
							<strong>{bot?.name ?? wait.botId}</strong>
						</span>
						{due !== null && (
							<>
								<span className="v2-sch-sep">·</span>
								<span>{t("schedule.v2.waitDue", { when: shortWhen(due, now) })}</span>
							</>
						)}
						{wait.eventTopic && (
							<>
								<span className="v2-sch-sep">·</span>
								<span>{t("schedule.v2.waitTopic", { topic: wait.eventTopic })}</span>
							</>
						)}
					</div>
				</div>
				<div className="v2-cap-actions">
					<button
						type="button"
						className="v2-cap-danger"
						disabled={cancelling}
						onClick={() => onCancel(wait)}
					>
						{cancelling ? t("schedule.v2.waitCancelling") : t("schedule.v2.waitCancel")}
					</button>
				</div>
			</div>
		</div>
	);
}
