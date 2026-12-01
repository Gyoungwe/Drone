import type { HandoffBrief } from "@drone/shared";
import type { BotRunDeps } from "../bots/run-tracker";
import type { AgentSession, AgentSessionEvent, ToolDefinition } from "../session-engine/sdk";
import type { SubagentDefinition } from "../tools/subagent/agents";
import { firstChildMessage, isNumberedBot } from "./brief";
import { candidateStates } from "./candidates";
import { makeHandoffReportTool } from "./report-tool";
import { assertResultDir } from "./work-extras";

/** 运行器接交接的两处调用：给子会话的工具、发首条消息并在没交回报时提醒一次。 */

/** 宿主提醒交回报的那条消息（同一次工作里最多一次）。 */
export const HANDOFF_REMINDER =
	"You stopped without calling handoff_report. Call handoff_report now, once: verdict pass, issue or blocked, a short summary, and at least one evidence item (each finding needs its own evidence). If you cannot finish, report blocked with evidence of what stopped you.";

type ChildSession = Pick<AgentSession, "prompt" | "sendUserMessage" | "subscribe" | "sessionId" | "messages">;

interface ChildInput {
	agent: Pick<SubagentDefinition, "bot" | "source">;
	task: string;
	brief?: HandoffBrief;
	signal?: AbortSignal;
}

/** 有编号的 bot 的子会话总有 handoff_report（名字在 ALWAYS_CHILD_TOOLS 里才过得了白名单）。 */
export function handoffChildTools(deps: BotRunDeps, input: ChildInput): ToolDefinition[] {
	return isNumberedBot(input.agent) ? [makeHandoffReportTool(deps) as ToolDefinition] : [];
}

function stoppedAbnormally(session: ChildSession): boolean {
	const last = [...session.messages]
		.reverse()
		.find((message) => (message as { role?: string }).role === "assistant") as
		| { stopReason?: string }
		| undefined;
	return last?.stopReason === "error" || last?.stopReason === "aborted";
}

/** 最后一条助手消息的文字（与运行器取结论的口径相同）。 */
function lastAssistantText(session: ChildSession): string {
	const last = [...session.messages]
		.reverse()
		.find((message) => (message as { role?: string }).role === "assistant") as
		| { content?: unknown }
		| undefined;
	if (!Array.isArray(last?.content)) return "";
	return last.content
		.filter((block): block is { type: "text"; text: string } => {
			const item = block as { type?: string; text?: unknown };
			return item.type === "text" && typeof item.text === "string";
		})
		.map((block) => block.text)
		.join("")
		.trim();
}

/** 提醒后交了回报：附在原结论后面的固定格式。 */
export function reportAppendix(verdict: string, summary: string): string {
	return `Handoff report (submitted after a reminder): ${verdict}\n${summary}`;
}

function nextSettled(session: ChildSession): Promise<void> {
	return new Promise((resolve) => {
		const off = session.subscribe((event: AgentSessionEvent) => {
			if (event.type !== "agent_settled") return;
			off();
			resolve();
		});
	});
}

/**
 * 工作正常结束而没有合格的回报：在同一会话里提醒一次（带 deliverAs），等它这一轮结束。
 * 提醒过时返回交给父会话的结论：提醒前它原本的结果文字，提醒后交了回报再附上结论与摘要；
 * 没提醒返回 undefined（运行器照旧取最后一条助手消息）。
 */
async function remindOnce(
	deps: BotRunDeps,
	session: ChildSession,
	input: ChildInput,
): Promise<string | undefined> {
	const runId = deps.bots?.runs.liveIdentity(session.sessionId)?.runId;
	const recorder = deps.bots?.runs.handoffs;
	if (!runId || !recorder?.isOpen(runId) || recorder.hasReport(runId)) return undefined;
	if (input.signal?.aborted || stoppedAbnormally(session)) return undefined;
	const original = lastAssistantText(session);
	await recorder.markReminded(runId);
	const settled = nextSettled(session);
	await session.sendUserMessage(HANDOFF_REMINDER, { deliverAs: "followUp" });
	await settled;
	const report = recorder.hasReport(runId) ? (await recorder.get(runId))?.report : undefined;
	return report
		? [original, reportAppendix(report.verdict, report.summary)].filter(Boolean).join("\n\n")
		: original;
}

/**
 * 发子会话首条消息（有任务书时是渲染后的任务书，否则原样任务文字）并等这次工作结束；
 * 有交接而没交回报时提醒一次。之后仍没交的由运行结束时宿主代记。
 * 返回值：提醒过时交给父会话的结论（见 remindOnce），否则 undefined。
 */
export async function promptWithHandoff(
	deps: BotRunDeps,
	session: ChildSession,
	input: ChildInput,
	untilSettled: () => Promise<void> | undefined,
): Promise<string | undefined> {
	// expandPromptTemplates: false——子会话无任何模板/命令，任务文本以 "/" 开头也不触发命令解析
	const brief = isNumberedBot(input.agent) ? input.brief : undefined;
	const runId = deps.bots?.runs.liveIdentity(session.sessionId)?.runId;
	const work = runId ? deps.bots?.runs.handoffs?.liveExtras(runId) : undefined;
	assertResultDir(input.agent, work);
	await session.prompt(firstChildMessage({ task: input.task, brief, work }), {
		expandPromptTemplates: false,
	});
	await untilSettled();
	const kept = await remindOnce(deps, session, input);
	const notice = runId ? await candidatesNotice(deps, runId) : undefined;
	return notice ? [kept ?? lastAssistantText(session), notice].filter(Boolean).join("\n\n") : kept;
}

/**
 * 回报里带候选时附在交给父会话的结论后面（T676）：说明什么都还没写，要按「收候选」方案给用户看、
 * 用户同意后再写。
 */
async function candidatesNotice(deps: BotRunDeps, runId: string): Promise<string | undefined> {
	const record = await deps.bots?.runs.handoffs?.get(runId);
	const pending = record ? candidateStates(record) : [];
	if (!pending.length) return undefined;
	return [
		`Candidates in handoff ${runId} (nothing has been written): ${pending.length}. Show them to the user with handoff_candidates({run_id: "${runId}"}) and write one only after the user adopts it (main-candidates playbook).`,
		...pending.map(({ index, candidate }) => `${index + 1}. [${candidate.kind}] ${candidate.title}`),
	].join("\n");
}
