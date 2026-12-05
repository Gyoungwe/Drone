import { type BotScheduleEntry, CHANNEL_MESSAGE_MAX } from "@drone/shared";
import { createLogger } from "../log";
import type { ChannelMessage } from "./channel";
import type { HostDispatcher } from "./dispatcher";
import { nextDue, planRoutine, routineIds } from "./routines";

const log = createLogger("dispatch-intake");

/** 频道正文进任务书前：去掉控制符与双向控制符（保留换行与制表），最长与任务书一项相同。 */
const MAX_GOAL = CHANNEL_MESSAGE_MAX;
/** 去掉控制符与双向控制符（保留换行与制表）；用户从界面发的消息也按这一条清洗。 */
export const stripChannelControls = (body: string) =>
	body.replaceAll(/(?![\n\t])[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "");
const cleanGoal = (body: string) => stripChannelControls(body).slice(0, MAX_GOAL);

/**
 * 频道消息进分派器：只收宿主签名的消息，每条消息里点名的每个 bot 一个任务，幂等键 = 来源 + 主题 +
 * 消息摘要（含签名，同一条被复制重贴也只起一次）+ bot。主题的游标（已处理几条）与任务行在同一次写里推进。
 */
export async function takeChannelMessages(
	dispatcher: HostDispatcher,
	topic: string,
	messages: readonly ChannelMessage[],
): Promise<void> {
	await dispatcher.apply((txn) => {
		const cursor = Math.min(txn.state.channels[topic] ?? 0, messages.length);
		for (const message of messages.slice(cursor))
			for (const botId of message.signed ? message.mentions : [])
				txn.receive({
					key: `channel:${topic}@${message.hash}:${botId}`,
					source: "channel",
					triggerId: `${topic}#${message.ordinal}`,
					botId,
					botName: botId,
					goal: cleanGoal(message.body),
					topic,
					project: null,
				});
		txn.state.channels[topic] = messages.length;
	});
	await dispatcher.pump();
}

/** 有例行任务的 bot（名册里的用户级与自带定义）。 */
export interface RoutineBot {
	botId: string;
	botName: string;
	schedule: readonly BotScheduleEntry[];
}

export interface RoutineClockOptions {
	now?: () => number;
	/** IANA 时区（缺省用进程本地时区）。 */
	timezone?: string;
}

/** 计时器最长睡这么久就醒来核对一次（定义改了、时钟跳了都能接上）。 */
const MAX_SLEEP_MS = 60 * 60 * 1000;

/**
 * 例行任务的定时：到点时刻全部由 croner 从定义算；准时的照常起，错过的只记一条「错过了几次」，
 * 定义开了补跑才补最近一次。电脑睡醒后由 `check()` 立即核对一次（主进程转来电源恢复事件）。
 */
export class RoutineClock {
	private timer: NodeJS.Timeout | null = null;
	private running = false;
	private checking: Promise<void> = Promise.resolve();

	constructor(
		private readonly dispatcher: HostDispatcher,
		private readonly bots: () => Promise<RoutineBot[]>,
		private readonly options: RoutineClockOptions = {},
	) {}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	async start(): Promise<void> {
		this.running = true;
		await this.check();
	}

	stop(): void {
		this.running = false;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/** 正在跑的核对结束。 */
	idle(): Promise<void> {
		return this.checking;
	}

	/** 核对一次所有例行任务（串行）。 */
	check(): Promise<void> {
		this.checking = this.checking
			.then(() => this.checkOnce())
			.catch((error: unknown) => log.warn("routine check failed", { error: String(error) }));
		return this.checking;
	}

	private async checkOnce(): Promise<void> {
		const now = this.now();
		const bots = await this.bots();
		await this.dispatcher.apply((txn) => {
			for (const bot of bots) {
				const ids = routineIds(bot.botId, bot.schedule);
				bot.schedule.forEach((entry, index) => {
					const id = ids[index] ?? `${bot.botId}.${index}`;
					if (!entry.enabled) {
						delete txn.state.routines[id];
						return;
					}
					const plan = planRoutine(entry, txn.state.routines[id], now, this.options.timezone);
					if (!plan) return;
					txn.state.routines[id] = plan.cursor;
					const base = {
						source: "schedule" as const,
						botId: bot.botId,
						botName: bot.botName,
						goal: entry.task.slice(0, 400),
						routineName: entry.name,
						project: entry.project ?? null,
					};
					if (plan.missed)
						txn.event({
							...base,
							kind: "missed",
							taskId: null,
							triggerId: `${id}@${new Date(plan.missed.latest).toISOString()}`,
							missedCount: plan.missed.count,
							reason: entry.catchUp
								? "missed-while-off: the app was closed or asleep; the latest one is run now"
								: "missed-while-off: the app was closed or asleep; not run again (catch-up is off)",
						});
					if (plan.fire !== undefined)
						txn.receive({
							...base,
							goal: entry.task,
							key: `schedule:${id}@${plan.fire}`,
							triggerId: `${id}@${new Date(plan.fire).toISOString()}`,
						});
				});
			}
		});
		await this.dispatcher.pump();
		if (this.running) this.arm(now, bots);
	}

	/** 睡到最近的下一个应触发时刻（最长一小时）。 */
	private arm(now: number, bots: RoutineBot[]): void {
		if (this.timer) clearTimeout(this.timer);
		const next = bots
			.flatMap((bot) => bot.schedule.filter((entry) => entry.enabled))
			.map((entry) => nextDue(entry, now, this.options.timezone))
			.filter((at): at is number => at !== undefined)
			.reduce((min, at) => Math.min(min, at), now + MAX_SLEEP_MS);
		this.timer = setTimeout(() => void this.check(), Math.max(1000, next - now));
		this.timer.unref?.();
	}
}
