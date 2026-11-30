import type { HandoffBrief } from "@drone/shared";
import type { DispatchTask } from "./store";

/** 任务书五项的上限与交接记录相同。 */
const MAX = 4000;

/**
 * 宿主替唤醒的工作写的最小任务书（规则 3）：目标取消息正文或例行任务的「做什么」，其余四项是固定句式。
 * 五项都由宿主填，交接记录里派活方是宿主（fromBotId 为 null，trigger.by = "host"）。
 */
export function hostBrief(
	task: Pick<DispatchTask, "goal" | "source" | "routineName" | "topic" | "project">,
): HandoffBrief {
	const origin =
		task.source === "channel"
			? `a message in the global channel "${task.topic ?? ""}"`
			: `the routine "${task.routineName ?? ""}"`;
	const where = task.project
		? `Work only inside the project ${task.project}.`
		: "There is no project: work in the daily space and use only global memory; do not create a .pi folder.";
	return {
		goal: task.goal.trim().slice(0, MAX) || "(empty request)",
		scope: `Nobody assigned this live: the host started it from ${origin}. ${where} Do not spend money, use quota or send anything outside without asking.`,
		acceptance: "The request is answered, or you say clearly why it cannot be answered now.",
		verification: "The user reads your handoff report later; every finding must point to its evidence.",
		deliverables:
			"One handoff report: pass with evidence, issue with what is wrong, or blocked with the questions the user must answer.",
	};
}

/** 子会话的任务文字（任务书之外的原任务一节）。 */
export function hostTaskText(task: Pick<DispatchTask, "goal" | "source" | "triggerId">): string {
	const label = task.source === "channel" ? "Channel message" : "Routine";
	return `${label} ${task.triggerId}:\n\n${task.goal.trim()}`;
}
