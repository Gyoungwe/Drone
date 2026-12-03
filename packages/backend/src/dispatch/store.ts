import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	DISPATCH_EVENTS_MAX,
	type DispatchEvent,
	DispatchEventSchema,
	DispatchSourceSchema,
} from "@drone/shared";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { JsonStore } from "../json-store";
import { droneDir } from "../storage/drone-dir";

/** 分派器存储：<agentDir>/drone/bot-dispatch.json。任务行、只追加的事件、例行任务与频道的游标、「上次看过」。 */
export const DISPATCH_FILE = "bot-dispatch.json";
/** 任务行上限：超过时先删最老的已了结任务（等你定的保留）。 */
export const DISPATCH_TASKS_MAX = 500;

const TaskStateSchema = Type.Union([
	Type.Literal("pending"),
	Type.Literal("queued"),
	Type.Literal("awaiting-confirmation"),
	Type.Literal("started"),
	Type.Literal("completed"),
	Type.Literal("failed"),
	Type.Literal("skipped"),
	Type.Literal("rejected"),
	Type.Literal("interrupted"),
]);
const Verdict = Type.Union([Type.Literal("pass"), Type.Literal("issue"), Type.Literal("blocked")]);

const DispatchTaskSchema = Type.Object(
	{
		taskId: Type.String({ minLength: 1 }),
		/** 幂等键：来源 + 消息编号（+ bot），或来源 + 例行任务编号 + 应触发时刻。 */
		key: Type.String({ minLength: 1 }),
		source: DispatchSourceSchema,
		triggerId: Type.String({ minLength: 1 }),
		botId: Type.String({ minLength: 1 }),
		botName: Type.String(),
		goal: Type.String(),
		routineName: Type.Optional(Type.String()),
		topic: Type.Optional(Type.String()),
		project: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		createdAt: Type.Number(),
		state: TaskStateSchema,
		handoffId: Type.Optional(Type.String()),
		verdict: Type.Optional(Verdict),
		summary: Type.Optional(Type.String()),
		questions: Type.Optional(Type.Array(Type.String())),
		/** 回报里交回的候选条数（T676）：有就等用户在主会话里定，绝不自动写。 */
		candidates: Type.Optional(Type.Integer({ minimum: 0 })),
		reason: Type.Optional(Type.String()),
		resolved: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type DispatchTask = Static<typeof DispatchTaskSchema>;
export type DispatchTaskState = DispatchTask["state"];

const DispatchStateSchema = Type.Object(
	{
		v: Type.Literal(1),
		seq: Type.Integer({ minimum: 0 }),
		tasks: Type.Array(DispatchTaskSchema),
		events: Type.Array(DispatchEventSchema),
		/** 例行任务编号 → 已处理到的应触发时刻（毫秒）。 */
		routines: Type.Record(Type.String(), Type.Number()),
		/** 频道主题 → 已处理的消息条数。 */
		channels: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
		/** 用户上次看过追赶摘要的时刻。 */
		seenAt: Type.Number(),
	},
	{ additionalProperties: false },
);
export type DispatchState = Static<typeof DispatchStateSchema>;

const empty = (): DispatchState => ({
	v: 1,
	seq: 0,
	tasks: [],
	events: [],
	routines: {},
	channels: {},
	seenAt: 0,
});

function parse(raw: string): DispatchState {
	const value: unknown = JSON.parse(raw);
	if (!Check(DispatchStateSchema, value)) throw new Error("Invalid dispatch store");
	return value;
}

/** 一次触发：任务行的内容（编号、状态、时间由存储填）。 */
export type NewTask = Omit<DispatchTask, "taskId" | "createdAt" | "state">;
/** 一行留痕（序号、时间由存储填；决策空位缺省为空，例行任务筛选时填分数与阈值）。 */
export type EventInput = Omit<DispatchEvent, "seq" | "at" | "decision"> & {
	decision?: DispatchEvent["decision"];
};

export const eventOf = (task: DispatchTask): Omit<EventInput, "kind"> => ({
	taskId: task.taskId,
	botId: task.botId,
	botName: task.botName,
	source: task.source,
	triggerId: task.triggerId,
	goal: task.goal.slice(0, 400),
	project: task.project,
	...(task.routineName ? { routineName: task.routineName } : {}),
	...(task.topic ? { topic: task.topic } : {}),
});

const TERMINAL: ReadonlySet<DispatchTaskState> = new Set([
	"completed",
	"failed",
	"skipped",
	"rejected",
	"interrupted",
]);
/** 等用户定的：等确认的任务、回报「有疑点」的、回报「卡住了」且带问题的、回报带候选的（处理掉之前一直在）。 */
export const waitsForUser = (task: DispatchTask): boolean =>
	!task.resolved &&
	(task.state === "awaiting-confirmation" ||
		task.verdict === "issue" ||
		(task.verdict === "blocked" && (task.questions?.length ?? 0) > 0) ||
		(task.candidates ?? 0) > 0);

/** 写入事务里能做的事：加任务、改任务、追加事件。每次 apply 是一次原子写（行与事件一起落盘）。 */
export interface DispatchTxn {
	readonly state: DispatchState;
	addTask(task: NewTask): DispatchTask;
	/** 幂等收一次触发：同一个键只落一次任务行与一条 received 事件；重复时返回 undefined。 */
	receive(task: NewTask): DispatchTask | undefined;
	setTask(taskId: string, change: Partial<DispatchTask>): DispatchTask;
	event(input: EventInput): DispatchEvent;
}

export class DispatchStore {
	private readonly json: JsonStore<DispatchState>;

	constructor(
		agentDir: string,
		private readonly now: () => number = Date.now,
	) {
		this.json = new JsonStore<DispatchState>({
			path: join(droneDir(agentDir), DISPATCH_FILE),
			storageId: "agent-bot-dispatch",
			defaultValue: empty,
			parse,
		});
	}

	/** 读当前状态（损坏时抛出：分派器拒绝工作，不覆盖用户的文件）。 */
	async read(): Promise<DispatchState> {
		return this.json.readStrictSync();
	}

	/** 一次原子读改写；返回本次追加的事件（调用方据此推送变化）。 */
	async apply<R>(change: (txn: DispatchTxn) => R): Promise<{ result: R; events: DispatchEvent[] }> {
		const events: DispatchEvent[] = [];
		let result: R | undefined;
		await this.json.update((state) => {
			result = change(this.txn(state, events));
			state.events.push(...events);
			if (state.events.length > DISPATCH_EVENTS_MAX)
				state.events.splice(0, state.events.length - DISPATCH_EVENTS_MAX);
			prune(state);
		});
		return { result: result as R, events };
	}

	private txn(state: DispatchState, events: DispatchEvent[]): DispatchTxn {
		const at = this.now();
		const find = (taskId: string) => {
			const task = state.tasks.find((candidate) => candidate.taskId === taskId);
			if (!task) throw new Error(`dispatch-task-missing: ${taskId}`);
			return task;
		};
		const addTask = (input: NewTask) => {
			const task: DispatchTask = { ...input, taskId: randomUUID(), createdAt: at, state: "pending" };
			state.tasks.push(task);
			return task;
		};
		const event = (input: EventInput) => {
			state.seq += 1;
			const added: DispatchEvent = {
				...input,
				seq: state.seq,
				at,
				decision: input.decision ?? { score: null, threshold: null },
			};
			events.push(added);
			return added;
		};
		return {
			state,
			addTask,
			receive: (input) => {
				if (state.tasks.some((task) => task.key === input.key)) return undefined;
				const task = addTask(input);
				event({ ...eventOf(task), kind: "received" });
				return task;
			},
			setTask: (taskId, change) => Object.assign(find(taskId), change),
			event,
		};
	}
}

/** 任务行超过上限时先删最老的已了结、不等用户的任务。 */
function prune(state: DispatchState): void {
	let excess = state.tasks.length - DISPATCH_TASKS_MAX;
	if (excess <= 0) return;
	state.tasks = state.tasks.filter((task) => {
		if (excess > 0 && TERMINAL.has(task.state) && !waitsForUser(task)) {
			excess -= 1;
			return false;
		}
		return true;
	});
}
