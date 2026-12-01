import type { CatchUp, CatchUpItem, DispatchEvent } from "@drone/shared";
import { type DispatchState, type DispatchTask, waitsForUser } from "./store";

const HAPPENED_KINDS = ["completed", "failed", "skipped", "rejected", "missed", "interrupted"] as const;
type HappenedEvent = DispatchEvent & { kind: (typeof HAPPENED_KINDS)[number] };
const happenedKind = (event: DispatchEvent): event is HappenedEvent =>
	(HAPPENED_KINDS as readonly string[]).includes(event.kind);

type ItemBase = Omit<CatchUpItem, "kind" | "at">;

function base(task: DispatchTask): ItemBase {
	return {
		taskId: task.taskId,
		botId: task.botId,
		botName: task.botName,
		source: task.source,
		goal: task.goal.slice(0, 400),
		project: task.project,
		...(task.routineName ? { routineName: task.routineName } : {}),
		...(task.topic ? { topic: task.topic } : {}),
		...(task.reason ? { reason: task.reason.slice(0, 500) } : {}),
		...(task.handoffId ? { handoffId: task.handoffId } : {}),
		...(task.verdict ? { verdict: task.verdict } : {}),
		...(task.summary ? { summary: task.summary.slice(0, 500) } : {}),
		...(task.questions?.length ? { questions: task.questions.slice(0, 10) } : {}),
		...(task.candidates ? { candidates: task.candidates } : {}),
	};
}

/** 等你定的种类：等确认 > 有疑点 > 卡住了带问题 > 只带候选（回报通过但有候选等你决定写不写）。 */
function waitingKind(task: DispatchTask): CatchUpItem["kind"] {
	if (task.state === "awaiting-confirmation") return "awaiting-confirmation";
	if (task.verdict === "issue") return "issue";
	if (task.verdict === "blocked" && (task.questions?.length ?? 0) > 0) return "blocked";
	return "candidates";
}

/** 等你定的那件事最后一次变化的时刻（等确认 = 进入等待的那一行；回报 = 完成那一行）。 */
function waitingSince(state: DispatchState, task: DispatchTask): number {
	for (let i = state.events.length - 1; i >= 0; i--) {
		const event = state.events[i];
		if (event?.taskId === task.taskId && event.kind !== "received") return event.at;
	}
	return task.createdAt;
}

function fromEvent(event: HappenedEvent): CatchUpItem {
	const { kind, at, taskId, botId, botName, source, goal, project } = event;
	return {
		kind,
		at,
		taskId,
		botId,
		botName,
		source,
		goal,
		project,
		...(event.routineName ? { routineName: event.routineName } : {}),
		...(event.topic ? { topic: event.topic } : {}),
		...(event.reason ? { reason: event.reason } : {}),
		...(event.missedCount ? { missedCount: event.missedCount } : {}),
		...(event.verdict ? { verdict: event.verdict } : {}),
		...(event.summary ? { summary: event.summary } : {}),
		...(event.handoffId ? { handoffId: event.handoffId } : {}),
	};
}

/**
 * 追赶摘要（只读）：先列等用户定的（等确认、回报「卡住了」且带问题、回报「有疑点」、回报带候选——处理掉之前一直在，
 * 不因「看过了」消失），再列 since 之后发生过的（完成、跳过、错过、被拒、失败、中断）。都是新到旧。
 */
export function buildCatchUp(state: DispatchState, since: number): CatchUp {
	const waitingTasks = state.tasks.filter(waitsForUser);
	const waitingIds = new Set(waitingTasks.map((task) => task.taskId));
	const waiting: CatchUpItem[] = waitingTasks
		.map((task) => ({ ...base(task), kind: waitingKind(task), at: waitingSince(state, task) }))
		.sort((a, b) => b.at - a.at);
	const happened = state.events
		.filter(happenedKind)
		.filter((event) => event.at > since)
		.filter((event) => !(event.taskId && waitingIds.has(event.taskId)))
		.map(fromEvent)
		.reverse();
	return { since, waiting, happened };
}
