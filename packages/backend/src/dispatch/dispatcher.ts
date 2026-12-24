import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { DispatchEvent, HandoffRecord, HandoffTrigger } from "@drone/shared";
import { MAIN_BOT_ID } from "../bots/catalog";

import { createLogger } from "../log";
import type { SubagentUsage } from "../tools/subagent/runner";
import {
	BACKGROUND_SLOT_LIMIT,
	backgroundSlotFree,
	onNativeSlotReleased,
	runAsBackground,
} from "../tools/subagent/slots";
import { type DispatchStore, type DispatchTask, type DispatchTxn, eventOf } from "./store";

type RoutineScreening = Pick<DispatchEvent, "decision" | "screening"> & { run: boolean; reason?: string };
export type RoutineScreen = (
	task: Pick<DispatchTask, "goal" | "botName" | "routineName">,
) => Promise<RoutineScreening>;

const log = createLogger("dispatch");

/** Minimal bot descriptor read from `@gyoungwe/pi-bots/store` for host dispatch decisions. */
export interface DispatchBotDescriptor {
	readonly id: string;
	readonly name: string;
	readonly enabled: boolean;
	readonly bundled: boolean;
	readonly bundledVerified: boolean;
	readonly idDerived: boolean;
	readonly sourcePath: string;
	readonly sha256: string;
	readonly draft?: boolean;
	readonly verificationError?: string;
}

export interface DispatchBudgetOverrides {
	readonly maxEffectiveTokens?: number;
	readonly maxWallMs?: number;
	readonly maxTurns?: number;
}

export interface DispatchRunInput {
	bot: DispatchBotDescriptor;
	/** Raw prompt text; the host sends `/bot run <botId> --source channel|schedule <prompt>`. */
	prompt: string;
	source: "channel" | "schedule";
	cwd: string;
	trigger: HandoffTrigger;
	/** 没有项目（日常空间）：运行索引与交接里的项目一栏为空。 */
	noProject: boolean;
	/** 超时或应用退出时中止这次工作（名额随之释放）。 */
	signal: AbortSignal;
	/** Optional tightened budget overrides (strictly capped downward against host defaults). */
	budget?: DispatchBudgetOverrides;
}

export interface DispatchRunResult {
	exitCode: number;
	error?: string;
	usage?: SubagentUsage;
	handoff?: HandoffRecord | null;
}

/** 分派器用到的宿主能力（组合根注入；测试换成假的）。 */
export interface DispatchHost {
	/** 名册里的 bot（用户级与自带）。 */
	findBot(botId: string): Promise<DispatchBotDescriptor | undefined>;
	/** 用户在本进程内确认过这份内容（自带的不需要）。只读：分派器从不替用户确认。 */
	isConfirmed(bot: DispatchBotDescriptor): boolean;
	/** 后台任务开关与每日用量（按工作区）。 */
	background(cwd: string): Promise<{ enabled: boolean; exhausted: boolean }>;
	recordUsage(cwd: string, usage: SubagentUsage): Promise<void>;
	projectTrusted(dir: string): boolean;
	/** 日常空间（没有项目时的工作目录）。 */
	dailyDir: string;
	run(input: DispatchRunInput): Promise<DispatchRunResult>;
	/** 例行任务起之前的决策模型筛选（只会少跑，不会多跑）；缺省不筛。 */
	screen?: RoutineScreen;
}

type Outcome = Partial<DispatchTask> & { state: DispatchTask["state"] };
/** 不起工作的决定落到的状态（各写一行同名事件；筛掉的例行任务在事件里带分数与阈值）。 */
type Held = Partial<DispatchTask> & {
	state: "rejected" | "skipped" | "awaiting-confirmation" | "queued";
	decision?: DispatchEvent["decision"];
	screening?: DispatchEvent["screening"];
};
type Start = { start: true; bot: DispatchBotDescriptor; cwd: string; screened?: RoutineScreening };

/** 不起工作的原因（原因码 + 一句英文；界面按原因码出文案）。 */
const REASONS = {
	notFound: "bot-not-found: no bot with this id in your bots or the shipped ones",
	draft: "bot-draft: the bot is a draft and cannot run yet",
	disabled: "bot-disabled: the user turned this bot off",
	notReady: "bot-not-dispatchable: the definition has errors or clashes with another one",
	main: "bot-main-not-dispatchable: the main bot is the conversation itself",
	unnumbered: "bot-not-numbered: only bots with an id: in their file can be woken by the host",
	projectMissing: "project-missing: the routine's project folder does not exist",
	projectUntrusted: "project-untrusted: the routine's project is not trusted",
	off: "background-off: background jobs are switched off for this workspace",
	limit: "daily-limit-reached: today's background token limit is used up",
	confirm: "needs-confirmation: the user has not confirmed this bot since the app started",
	slots: "slots-busy: background work keeps one slot free for you; waiting for a slot",
	timeout: "run-timeout: background work ran past its time limit and was stopped",
} as const;

/** 一次后台工作最长跑这么久（卡住的工作不会一直占着名额）。 */
const BACKGROUND_RUN_MAX_MS = 60 * 60 * 1000;

/**
 * 宿主分派器（唯一一个）：频道消息与例行任务到点都经它。一次触发先在一个事务里落任务行与一条事件，
 * 再决定起不起工作；状态变化只追加事件。崩溃后重启：没起的接着处理，起过的标成中断、不重起。
 */
export class HostDispatcher {
	private readonly running = new Set<string>();
	private readonly aborts = new Set<AbortController>();
	private readonly listeners = new Set<(event: DispatchEvent) => void>();
	private pumping: Promise<void> = Promise.resolve();
	private stopped = false;
	private unsubscribeSlots: (() => void) | null = null;

	constructor(
		readonly store: DispatchStore,
		private readonly host: DispatchHost,
		private readonly runTimeoutMs = BACKGROUND_RUN_MAX_MS,
	) {}

	onEvent(listener: (event: DispatchEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** 启动恢复：上次进程起过、没写结果的任务标成中断（不重起）；然后处理还没起的。 */
	async start(): Promise<void> {
		this.stopped = false;
		// 任何名额释放（包括用户自己的工作）都重新看一眼排队的后台任务。
		this.unsubscribeSlots ??= onNativeSlotReleased(() => void this.pump());
		await this.apply((txn) => {
			for (const task of txn.state.tasks)
				if (task.state === "started") {
					txn.setTask(task.taskId, { state: "interrupted" });
					txn.event({
						...eventOf(task),
						kind: "interrupted",
						reason: "app-restarted: the app stopped while this work was running; it is not started again",
					});
				}
		});
		await this.pump();
	}

	stop(): void {
		this.stopped = true;
		this.unsubscribeSlots?.();
		this.unsubscribeSlots = null;
		// 已起的工作中止：结果不再落盘，任务留在「已起」，下次启动标成中断（与崩溃相同）。
		for (const controller of this.aborts) controller.abort(new Error("app-stopped"));
	}

	/** 正在跑的这一轮分派结束（已起的工作不等）。 */
	idle(): Promise<void> {
		return this.pumping;
	}

	/** 一次原子写并推送新事件。 */
	async apply<R>(change: (txn: DispatchTxn) => R): Promise<R> {
		const { result, events } = await this.store.apply(change);
		for (const event of events)
			for (const listener of this.listeners) {
				try {
					listener(event);
				} catch (error) {
					log.warn("dispatch listener failed", { error: String(error) });
				}
			}
		return result;
	}

	/** 依次处理还在等的任务（串行，一次只跑一份）。确认、名额释放、新触发后都会调。 */
	pump(): Promise<void> {
		this.pumping = this.pumping
			.then(() => this.pumpOnce())
			.catch((error: unknown) => {
				log.error("dispatch pump failed", { error: String(error) });
			});
		return this.pumping;
	}

	private async pumpOnce(): Promise<void> {
		if (this.stopped) return;
		const state = await this.store.read();
		const open = state.tasks.filter(
			(task) => task.state === "pending" || task.state === "queued" || task.state === "awaiting-confirmation",
		);
		for (const task of open) {
			if (this.running.has(task.taskId)) continue;
			const decision = await this.decide(task);
			if ("start" in decision) await this.begin(task, decision);
			else if (decision.state !== task.state) await this.settle(task, decision);
		}
	}

	private async decide(task: DispatchTask): Promise<Held | Start> {
		const bot = await this.host.findBot(task.botId);
		if (!bot) return { state: "rejected", reason: REASONS.notFound };
		if (bot.id === MAIN_BOT_ID) return { state: "rejected", reason: REASONS.main };
		if (bot.draft) return { state: "rejected", reason: REASONS.draft };
		if (!bot.enabled) return { state: "rejected", reason: REASONS.disabled };
		if (bot.verificationError) return { state: "rejected", reason: REASONS.notReady };
		if (bot.idDerived) return { state: "rejected", reason: REASONS.unnumbered };
		const cwd = task.project ?? this.host.dailyDir;
		if (task.project) {
			if (!isDirectory(task.project)) return { state: "skipped", reason: REASONS.projectMissing };
			if (!this.host.projectTrusted(task.project))
				return { state: "skipped", reason: REASONS.projectUntrusted };
		}
		const background = await this.host.background(cwd);
		if (!background.enabled) return { state: "skipped", reason: REASONS.off };
		if (background.exhausted) return { state: "skipped", reason: REASONS.limit };
		if (!(bot.bundled && bot.bundledVerified) && !this.host.isConfirmed(bot))
			return { state: "awaiting-confirmation", reason: REASONS.confirm };
		if (this.running.size >= BACKGROUND_SLOT_LIMIT || !backgroundSlotFree())
			return { state: "queued", reason: REASONS.slots };
		// 决策模型留的空位：只筛例行任务，在真要起的那一刻问一次；分数与阈值进事件。
		const screened = task.source === "schedule" ? await this.host.screen?.(task) : undefined;
		if (screened && !screened.run)
			return {
				state: "skipped",
				decision: screened.decision,
				...(screened.screening ? { screening: screened.screening } : {}),
				...(screened.reason ? { reason: screened.reason } : {}),
			};
		return { start: true, bot, cwd, ...(screened ? { screened } : {}) };
	}

	/** 不起工作的决定：改任务状态并写一行（排队、等确认只在状态变化时写一次）。 */
	private settle(task: DispatchTask, outcome: Held): Promise<void> {
		const { decision, screening, ...change } = outcome;
		return this.apply((txn) => {
			txn.setTask(task.taskId, change);
			txn.event({
				...eventOf(task),
				kind: outcome.state,
				...(outcome.reason ? { reason: outcome.reason } : {}),
				...(decision ? { decision } : {}),
				...(screening ? { screening } : {}),
			});
		});
	}

	/** 先落「已起」再起工作：进程在两者之间没了，重启时它会被标成中断而不是再起一次。 */
	private async begin(task: DispatchTask, { bot, cwd, screened }: Start): Promise<void> {
		this.running.add(task.taskId);
		try {
			await this.apply((txn) => {
				txn.setTask(task.taskId, { state: "started", botName: bot.name });
				txn.event({
					...eventOf({ ...task, botName: bot.name }),
					kind: "started",
					...(screened ? { decision: screened.decision } : {}),
					...(screened?.screening ? { screening: screened.screening } : {}),
					...(screened?.reason ? { reason: screened.reason } : {}),
				});
			});
		} catch (error) {
			this.running.delete(task.taskId);
			throw error;
		}
		void this.work(task, bot, cwd, screened).catch((error: unknown) =>
			log.error("dispatch result not recorded", { taskId: task.taskId, error: String(error) }),
		);
	}

	private async work(
		task: DispatchTask,
		bot: DispatchBotDescriptor,
		cwd: string,
		screened?: RoutineScreening,
	): Promise<void> {
		let outcome: Outcome;
		const controller = new AbortController();
		this.aborts.add(controller);
		const timer = setTimeout(() => controller.abort(new Error(REASONS.timeout)), this.runTimeoutMs);
		timer.unref?.();
		try {
			if (!task.project) await mkdir(cwd, { recursive: true });
			const result = await runAsBackground(() =>
				this.host.run({
					bot,
					prompt: task.goal.slice(0, 4000),
					source: task.source,
					cwd,
					trigger: { by: "host", source: task.source, triggerId: task.triggerId, taskId: task.taskId },
					noProject: !task.project,
					signal: controller.signal,
				}),
			);
			if (result.usage)
				await this.host.recordUsage(cwd, result.usage).catch((error: unknown) => {
					log.warn("background usage not recorded", { error: String(error) });
				});
			outcome = finished(result);
		} catch (error) {
			outcome = {
				state: "failed",
				reason: `run-failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		} finally {
			clearTimeout(timer);
			this.aborts.delete(controller);
		}
		if (outcome.state === "failed" && controller.signal.reason?.message === REASONS.timeout)
			outcome = { ...outcome, reason: REASONS.timeout };
		if (this.stopped) {
			this.running.delete(task.taskId);
			return;
		}
		try {
			await this.apply((txn) => {
				txn.setTask(task.taskId, outcome);
				const { state, handoffId, verdict, summary, reason } = outcome;
				txn.event({
					...eventOf({ ...task, botName: bot.name }),
					kind: state === "completed" ? "completed" : "failed",
					...(screened ? { decision: screened.decision } : {}),
					...(screened?.screening ? { screening: screened.screening } : {}),
					...(handoffId ? { handoffId } : {}),
					...(verdict ? { verdict } : {}),
					...(summary ? { summary: summary.slice(0, 500) } : {}),
					...(reason ? { reason: reason.slice(0, 500) } : {}),
				});
			});
		} finally {
			this.running.delete(task.taskId);
			void this.pump();
		}
	}
}

/** 工作结束：有回报的按回报记（三态、摘要、卡住时的问题、候选条数）；运行失败记原因。 */
function finished(result: DispatchRunResult): Outcome {
	const report = result.handoff?.report;
	const handoffId = result.handoff?.handoffId;
	if (result.exitCode !== 0 && !report)
		return {
			state: "failed",
			reason: `run-failed: ${result.error ?? `exit ${result.exitCode}`}`,
			...(handoffId ? { handoffId } : {}),
		};
	return {
		state: "completed",
		...(handoffId ? { handoffId } : {}),
		...(report
			? {
					verdict: report.verdict,
					summary: report.summary.slice(0, 500),
					questions: report.questions.map((question) => question.question.slice(0, 500)).slice(0, 10),
					...(report.candidates?.length ? { candidates: report.candidates.length } : {}),
				}
			: {}),
	};
}

function isDirectory(path: string): boolean {
	return statSync(resolve(path), { throwIfNoEntry: false })?.isDirectory() === true;
}
