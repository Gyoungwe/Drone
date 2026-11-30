import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
	CatchUp,
	DispatchEvent,
	DispatchEventPage,
	DispatchEventQuery,
	UpcomingQuery,
	UpcomingRun,
} from "@drone/shared";
import { createLogger } from "../log";
import { validateTopic } from "../tools/channel-watch/init";
import { MESSAGES_FILE } from "../tools/channel-watch/post";
import { buildCatchUp } from "./catch-up";
import { GlobalChannelWatcher, globalChannelRoot, hostEntry } from "./channel";
import { type DispatchHost, HostDispatcher } from "./dispatcher";
import { type RoutineBot, RoutineClock, takeChannelMessages } from "./intake";
import { dueBetween, routineIds } from "./routines";
import { DispatchStore, waitsForUser } from "./store";
import { HostIntervals } from "./ticker";

const log = createLogger("dispatch-service");

/** 渲染端经 IPC 用的分派器查询面（留痕、追赶摘要、日程）与两个只认主框架的用户动作。 */
export interface DispatchServicePort {
	listEvents(query: DispatchEventQuery): Promise<DispatchEventPage>;
	catchUp(): Promise<CatchUp>;
	markSeen(): Promise<CatchUp>;
	resolve(taskId: string): Promise<CatchUp>;
	upcoming(query: UpcomingQuery): Promise<UpcomingRun[]>;
	onEvent(listener: (event: DispatchEvent) => void): () => void;
	/** 电脑从睡眠恢复（主进程转来）：立即核对一次例行任务。 */
	resume(): Promise<void>;
	/** 用户确认了某个 bot：等确认的任务重新判定。 */
	confirmed(): Promise<void>;
}

export interface DispatchServiceOptions {
	agentDir: string;
	host: DispatchHost;
	routineBots: () => Promise<RoutineBot[]>;
	now?: () => number;
	timezone?: string;
	/** 频道对账间隔（缺省 1 秒）。 */
	channelIntervalMs?: number;
}

/** 宿主持有一份：随应用启停（start / stop），不随会话开关。 */
export class DispatchService implements DispatchServicePort {
	readonly store: DispatchStore;
	readonly dispatcher: HostDispatcher;
	readonly channel: GlobalChannelWatcher;
	readonly clock: RoutineClock;
	/** 宿主的间隔任务（每日发现、知识维护）：随本服务停，睡醒时与例行任务一起核对。 */
	readonly intervals = new HostIntervals();
	private readonly now: () => number;
	/** 频道签名密钥：只在本进程内存里，重启即换（上个进程写了、还没收的消息不再算数）。 */
	private readonly channelKey = randomBytes(32);
	private starting: Promise<void> = Promise.resolve();

	constructor(private readonly options: DispatchServiceOptions) {
		this.now = options.now ?? Date.now;
		this.store = new DispatchStore(options.agentDir, this.now);
		this.dispatcher = new HostDispatcher(this.store, options.host);
		this.channel = new GlobalChannelWatcher({
			root: globalChannelRoot(options.agentDir),
			intervalMs: options.channelIntervalMs,
			key: this.channelKey,
			onMessages: (topic, messages) => takeChannelMessages(this.dispatcher, topic, messages),
		});
		this.clock = new RoutineClock(this.dispatcher, options.routineBots, {
			now: this.now,
			...(options.timezone ? { timezone: options.timezone } : {}),
		});
	}

	start(): Promise<void> {
		this.starting = (async () => {
			await this.dispatcher.start();
			await this.channel.start();
			await this.clock.start();
		})();
		return this.starting;
	}

	/**
	 * 只清计时器（没有文件监听句柄要关），并等正在进行的启动、对账、核对与分派这一轮写完（销毁后不再落盘）；
	 * 已经起了的后台工作照常跑完。
	 */
	async stop(): Promise<void> {
		this.intervals.stop();
		this.dispatcher.stop();
		await this.starting.catch(() => undefined);
		this.channel.stop();
		this.clock.stop();
		await Promise.all([this.channel.idle(), this.clock.idle(), this.dispatcher.idle()]);
	}

	/** 宿主往全局频道发一条（签名后追加并立即对账）；主会话工具与界面入口由后续单接到这里。 */
	async post(topic: string, message: string): Promise<void> {
		const problem = validateTopic(topic);
		if (problem) throw new Error(`channel-topic-invalid: ${problem}`);
		const dir = join(globalChannelRoot(this.options.agentDir), topic);
		await mkdir(dir, { recursive: true });
		await appendFile(join(dir, MESSAGES_FILE), hostEntry(this.channelKey, topic, message));
		await this.channel.scan();
	}

	async listEvents(query: DispatchEventQuery): Promise<DispatchEventPage> {
		const offset = query.offset ?? 0;
		const limit = query.limit ?? 50;
		const all = (await this.store.read()).events.filter(
			(event) => !query.botId || event.botId === query.botId,
		);
		const newestFirst = all.reverse();
		return { events: newestFirst.slice(offset, offset + limit), total: newestFirst.length, offset };
	}

	async catchUp(): Promise<CatchUp> {
		const state = await this.store.read();
		return buildCatchUp(state, state.seenAt);
	}

	async markSeen(): Promise<CatchUp> {
		const at = this.now();
		await this.dispatcher.apply((txn) => {
			txn.state.seenAt = Math.max(txn.state.seenAt, at);
		});
		return this.catchUp();
	}

	/** 处理掉一件等你定的回报；等确认的任务不在这里处理（要经确认 bot 才会起）。 */
	async resolve(taskId: string): Promise<CatchUp> {
		await this.dispatcher.apply((txn) => {
			const task = txn.state.tasks.find((candidate) => candidate.taskId === taskId);
			if (!task || !waitsForUser(task)) throw new Error(`dispatch-task-not-waiting: ${taskId}`);
			if (task.state === "awaiting-confirmation")
				throw new Error(`dispatch-task-needs-confirmation: confirm the bot to start ${taskId}`);
			txn.setTask(taskId, { resolved: true });
			txn.event({
				taskId,
				kind: "resolved",
				botId: task.botId,
				botName: task.botName,
				source: task.source,
				triggerId: task.triggerId,
				goal: task.goal.slice(0, 400),
				project: task.project,
			});
		});
		return this.catchUp();
	}

	async upcoming(query: UpcomingQuery): Promise<UpcomingRun[]> {
		const runs: UpcomingRun[] = [];
		for (const bot of await this.options.routineBots()) {
			const ids = routineIds(bot.botId, bot.schedule);
			bot.schedule.forEach((entry, index) => {
				if (!entry.enabled) return;
				for (const at of dueBetween(entry, query.from, query.to, this.options.timezone, 500))
					runs.push({
						botId: bot.botId,
						botName: bot.botName,
						routineId: ids[index] ?? `${bot.botId}.${index}`,
						routineName: entry.name,
						at,
					});
			});
		}
		return runs.sort((a, b) => a.at - b.at).slice(0, query.limit ?? 200);
	}

	onEvent(listener: (event: DispatchEvent) => void): () => void {
		return this.dispatcher.onEvent(listener);
	}

	async resume(): Promise<void> {
		log.info("power resumed: checking routines");
		this.intervals.resume();
		await this.clock.check();
	}

	async confirmed(): Promise<void> {
		await this.dispatcher.pump();
	}
}
