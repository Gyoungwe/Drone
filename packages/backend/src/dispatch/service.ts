import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
	CatchUp,
	CatchUpItem,
	DispatchEvent,
	DispatchEventPage,
	DispatchEventQuery,
	UpcomingQuery,
	UpcomingRun,
} from "@drone/shared";
import {
	CHANNEL_MESSAGE_MAX,
	type ChannelMessageInput,
	type RoutineTarget,
	USER_CHANNEL_TOPIC,
} from "@drone/shared";
import { MESSAGES_FILE, validateTopic } from "@gyoungwe/drone-harness/contracts";
import { BOT_ID_PATTERN } from "../bots/catalog";
import { createLogger } from "../log";
import type { HandoffServicePort } from "../services/bots";
import { GlobalChannelWatcher, globalChannelRoot, hostEntry } from "./channel";
import { type DispatchHost, HostDispatcher } from "./dispatcher";
import { type RoutineBot, RoutineClock, stripChannelControls, takeChannelMessages } from "./intake";
import { dueBetween, routineIds } from "./routines";
import { type DispatchState, DispatchStore, waitsForUser } from "./store";

const HAPPENED_KINDS = new Set<CatchUpItem["kind"]>([
	"completed",
	"failed",
	"skipped",
	"rejected",
	"missed",
	"interrupted",
]);

function buildCatchUpFromState(state: DispatchState, seenAt: number): CatchUp {
	const waiting: CatchUpItem[] = [];
	const waitingIds = new Set<string>();
	for (const task of state.tasks) {
		if (!waitsForUser(task)) continue;
		waitingIds.add(task.taskId);
		const kind: CatchUpItem["kind"] =
			task.state === "awaiting-confirmation"
				? "awaiting-confirmation"
				: task.verdict === "issue"
					? "issue"
					: task.verdict === "blocked"
						? "blocked"
						: "candidates";
		waiting.push({
			taskId: task.taskId,
			kind,
			botId: task.botId,
			botName: task.botName,
			source: task.source,
			goal: task.goal,
			at: task.createdAt,
			project: task.project ?? null,
			...(task.handoffId ? { handoffId: task.handoffId } : {}),
			...(task.summary ? { summary: task.summary } : {}),
			...(task.reason ? { reason: task.reason } : {}),
			...(task.questions?.length ? { questions: task.questions } : {}),
			...(task.candidates ? { candidates: task.candidates } : {}),
		});
	}
	waiting.sort((a, b) => b.at - a.at);
	const happened: CatchUpItem[] = [];
	for (const ev of state.events.slice().reverse()) {
		if (ev.at <= seenAt) continue;
		if (ev.taskId && waitingIds.has(ev.taskId)) continue;
		if (!HAPPENED_KINDS.has(ev.kind as CatchUpItem["kind"])) continue;
		happened.push({
			taskId: ev.taskId ?? "",
			kind: ev.kind as CatchUpItem["kind"],
			botId: ev.botId,
			botName: ev.botName,
			source: ev.source,
			goal: ev.goal,
			at: ev.at,
			project: ev.project ?? null,
			...(ev.handoffId ? { handoffId: ev.handoffId } : {}),
			...(ev.summary ? { summary: ev.summary } : {}),
			...(ev.reason ? { reason: ev.reason } : {}),
			...(ev.routineName ? { routineName: ev.routineName } : {}),
			...(ev.topic ? { topic: ev.topic } : {}),
			...(ev.missedCount !== undefined ? { missedCount: ev.missedCount } : {}),
			...(ev.decision ? { decision: ev.decision } : {}),
		});
	}
	return { since: seenAt, waiting, happened };
}

function pendingCandidateCount(
	record: {
		report?: { candidates?: ReadonlyArray<unknown> };
		adoptions?: ReadonlyArray<{ index?: number }>;
	} | null,
): number {
	const candidates = record?.report?.candidates ?? [];
	const adoptedIndices = new Set((record?.adoptions ?? []).map((a) => a.index));
	return candidates.filter((c, index) => {
		if (adoptedIndices.has(index)) return false;
		const rec = c as { decision?: unknown; status?: unknown };
		return !rec.decision && rec.status !== "adopted" && rec.status !== "rejected";
	}).length;
}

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
	/** 用户从界面给某个 bot 发一条频道消息（只经主窗口主框架的 IPC 到达；没有模型工具指向它）。 */
	postUserMessage(input: ChannelMessageInput): Promise<void>;
	/** 日程页「立即试跑」（只经主窗口主框架的 IPC 到达）：把一条例行任务现在就放进分派队列。 */
	runRoutineNow(target: RoutineTarget): Promise<void>;
}

export interface DispatchServiceOptions {
	agentDir: string;
	host: DispatchHost;
	routineBots: () => Promise<RoutineBot[]>;
	now?: () => number;
	timezone?: string;
	/** 频道对账间隔（缺省 1 秒）。 */
	channelIntervalMs?: number;
	/**
	 * 交接记录（T671）：回报类等你定的事以交接记录里的「已处理」为准——晨间简报与任务书卡共用这一个标记，
	 * 哪边标了两边都不再算等你定。
	 */
	handoffs: Pick<HandoffServicePort, "get" | "markHandled">;
}

/** 宿主持有一份：随应用启停（start / stop），不随会话开关。 */
export class DispatchService implements DispatchServicePort {
	readonly store: DispatchStore;
	readonly dispatcher: HostDispatcher;
	readonly channel: GlobalChannelWatcher;
	readonly clock: RoutineClock;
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

	/**
	 * 用户的消息：正文按分派器同一规则去掉控制符与双向控制符，去掉后为空或超过上限就拒绝（不悄悄截断）；
	 * 第一行只写 `@bot编号`，正文另起一行，所以正文里的 `@别的bot` 不算点名。宿主签名后写进 inbox 主题。
	 */
	async postUserMessage(input: ChannelMessageInput): Promise<void> {
		if (!BOT_ID_PATTERN.test(input.botId)) throw new Error(`channel-bot-invalid: ${input.botId}`);
		const text = stripChannelControls(input.text).trim();
		if (!text) throw new Error("channel-message-empty: the message has no text");
		if (text.length > CHANNEL_MESSAGE_MAX)
			throw new Error(`channel-message-too-long: at most ${CHANNEL_MESSAGE_MAX} characters`);
		await this.post(USER_CHANNEL_TOPIC, `@${input.botId}\n${text}`);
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
		const catchUp = buildCatchUpFromState(state, state.seenAt);
		const handled = await Promise.all(catchUp.waiting.map((item) => this.settled(item)));
		return { ...catchUp, waiting: catchUp.waiting.filter((_, index) => !handled[index]) };
	}

	/** 已处理，或（只带候选的）候选都已由用户定过：不再列在等你定里。 */
	private async settled(item: CatchUpItem): Promise<boolean> {
		if (await this.reportHandled(item.handoffId)) return true;
		if (item.kind !== "candidates" || !item.handoffId) return false;
		return pendingCandidateCount(await this.options.handoffs.get(item.handoffId)) === 0;
	}

	/** 交接记录里的「已处理」对得上它当前那份回报（bot 重交后不算）。 */
	private async reportHandled(handoffId: string | undefined): Promise<boolean> {
		const record = handoffId ? await this.options.handoffs.get(handoffId) : null;
		return !!record?.report && record.handled?.submittedAt === record.report.submittedAt;
	}

	async markSeen(): Promise<CatchUp> {
		const at = this.now();
		await this.dispatcher.apply((txn) => {
			txn.state.seenAt = Math.max(txn.state.seenAt, at);
		});
		return this.catchUp();
	}

	/**
	 * 处理掉一件等你定的回报；等确认的任务不在这里处理（要经确认 bot 才会起）。有交接记录时标记写进记录
	 * （与任务书卡同一个标记）；任务行的 resolved 只用于留存清理，以及交接记录已被清掉时。
	 */
	async resolve(taskId: string): Promise<CatchUp> {
		const before = (await this.store.read()).tasks.find((candidate) => candidate.taskId === taskId);
		if (!before || !waitsForUser(before) || (await this.reportHandled(before.handoffId)))
			throw new Error(`dispatch-task-not-waiting: ${taskId}`);
		if (before.state === "awaiting-confirmation")
			throw new Error(`dispatch-task-needs-confirmation: confirm the bot to start ${taskId}`);
		const record = before.handoffId ? await this.options.handoffs.get(before.handoffId) : null;
		if (record?.report) await this.options.handoffs.markHandled(record.handoffId);
		await this.dispatcher.apply((txn) => {
			const task = txn.state.tasks.find((candidate) => candidate.taskId === taskId);
			if (!task || task.resolved) return;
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

	/**
	 * 立即试跑：和到点一样进分派队列（确认、项目信任、后台开关、运行记录都照旧），触发时刻记为现在；
	 * 暂停的例行任务也能试跑（试跑不改它的开关，也不动到点游标）。找不到这条例行任务就报错。
	 */
	async runRoutineNow(target: RoutineTarget): Promise<void> {
		const now = this.now();
		const bot = (await this.options.routineBots()).find((item) => item.botId === target.botId);
		const entry = bot?.schedule[target.index];
		const routineId = bot && routineIds(bot.botId, bot.schedule)[target.index];
		if (!bot || !entry || !routineId) throw new Error(`routine-not-found: ${target.botId}#${target.index}`);
		await this.dispatcher.apply((txn) =>
			txn.receive({
				source: "schedule",
				botId: bot.botId,
				botName: bot.botName,
				goal: entry.task,
				routineName: entry.name,
				project: entry.project ?? null,
				key: `schedule:${routineId}@manual-${now}`,
				triggerId: `${routineId}@manual-${new Date(now).toISOString()}`,
			}),
		);
		await this.dispatcher.pump();
	}

	onEvent(listener: (event: DispatchEvent) => void): () => void {
		return this.dispatcher.onEvent(listener);
	}

	async resume(): Promise<void> {
		log.info("power resumed: checking routines");
		await this.clock.check();
	}

	async confirmed(): Promise<void> {
		await this.dispatcher.pump();
	}
}
