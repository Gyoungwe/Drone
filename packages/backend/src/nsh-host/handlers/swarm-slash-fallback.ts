import type {
	ResearchPlanSnapshot,
	ResearchPlansGetResult,
	ResearchPlansListResult,
	ResearchTicketSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { type NshHostContext, NshHostError } from "../types";
import { createResearchPlanHandlers } from "./research-plans";
import { finishLocalSlashCommand } from "./slash-commands";

const SWARM_CMD_RE = /^\/swarm(?:\s+([\s\S]*))?$/iu;
const PLAN_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/u;
const MAX_GOAL_CHARS = 4000;

const SWARM_HELP_TEXT = [
	"Swarm 多 Bot 科研协作命令速查：",
	"- `/swarm <研究目标>` — 创建研究工单账本，并行派发子 Bot 协作并安排关键产出独立盲审",
	"- `/swarm status [planId]`（或 `list`）— 查看当前项目研究计划与工单进度（零 Token）",
	"- `/swarm recover [planId]`（或 `resume`）— 从断点恢复已有研究计划",
	"- `/swarm handoff [planId]` — 触发跨厂商换班制并生成交接摘要",
	"- `/swarm help` — 显示本帮助说明",
].join("\n");

export type SwarmSlashFallbackResult =
	| { readonly handled: true; readonly messageId: string }
	| { readonly handled: false; readonly text: string };

export function validateSwarmPlanId(raw: string): string {
	const planId = raw.trim();
	if (!PLAN_ID_RE.test(planId)) {
		throw new NshHostError(
			"INVALID_ARGS",
			"Invalid planId: expected 1-80 characters matching [a-zA-Z0-9._-]",
		);
	}
	return planId;
}

export function sanitizeSwarmGoal(raw: string): string {
	const cleaned = raw
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: strip unsafe control chars except tab/LF
		.replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F]/gu, "")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll("```", "` ` `")
		.trim();
	return cleaned.length > MAX_GOAL_CHARS ? cleaned.slice(0, MAX_GOAL_CHARS) : cleaned;
}

function buildCoordinatorPrompt(goal: string): string {
	return [
		"你现在担任本次科研协作的 Swarm 主协调者（Coordinator）。请严格按以下契约执行：",
		'1. 先调用 `research_plan(action="create")` 为下方研究目标建立有界 DAG 研究工单账本，明确依赖关系、角色分工与互不冲突的文件写入边界。',
		"2. 按工单角色与无冲突文件边界并行派发子 Bot 执行独立任务，禁止多个子 Bot 同时写同一文件。",
		"3. 关键实验或统计参数卡（`param_card`）冻结前必须先向用户发起人工确认，严禁静默冻结。",
		"4. 关键研究产出必须安排独立盲审工单（`blind_review`），在盲审揭示前严禁读取或泄露隔离草稿。",
		"5. 汇总已验证产物与证据链，向用户汇报阶段结论与待决事项。",
		"",
		"<swarm_goal>",
		goal,
		"</swarm_goal>",
	].join("\n");
}

function buildRecoverPrompt(planId?: string): string {
	const target = planId
		? `调用 \`research_plan(action="recover", planId="${planId}")\` 恢复该研究计划的断点状态。`
		: `先调用 \`research_plan(action="list")\` 定位当前工作区最近的活跃或阻塞研究计划，再调用 \`research_plan(action="recover", planId=...)\` 执行断点恢复。`;
	return [
		"请作为 Swarm 主协调者执行研究计划断点恢复：",
		`1. ${target}`,
		"2. 核对已完成、就绪（ready）、阻塞（blocked）与挂起（parked）工单，绝不重复执行已完成工单。",
		"3. 遵循原有文件边界、参数卡人工确认与独立盲审隔离规则，继续推进剩余 DAG 工单并汇报进度。",
	].join("\n");
}

function buildHandoffPrompt(planId?: string): string {
	const target = planId
		? `调用 \`research_plan(action="shift_handover", planId="${planId}")\` 触发跨厂商换班制交接。`
		: `先调用 \`research_plan(action="list")\` 定位当前工作区活跃研究计划，再调用 \`research_plan(action="shift_handover", planId=...)\` 触发跨厂商换班制交接。`;
	return [
		"请作为 Swarm 主协调者执行跨厂商换班交接：",
		`1. ${target}`,
		"2. 整理已完成产物摘要、未决工单与阻塞原因、已冻结或待确认的参数卡状态。",
		"3. 输出清晰的下一班次接手指令，严禁在盲审揭示前泄露任何隔离草稿内容。",
	].join("\n");
}

function formatTicketLine(ticket: ResearchTicketSnapshot): string {
	const isolated = ticket.blindVisibility === "isolated" && ticket.status !== "done";
	const assignee = ticket.assigneeBotId ? ` @${ticket.assigneeBotId}` : "";
	const suffix = isolated
		? " [盲审隔离中]"
		: [ticket.tainted ? "[tainted]" : "", ticket.blockerReason ? `阻塞: ${ticket.blockerReason}` : ""]
				.filter(Boolean)
				.join(" ");
	return `- [${ticket.status}] ${ticket.id} (${ticket.kind}${assignee}) ${ticket.title}${suffix ? ` ${suffix}` : ""}`;
}

function formatPlanDetail(plan: ResearchPlanSnapshot): string {
	const done = plan.tickets.filter((t) => t.status === "done").length;
	const budget = plan.rootBudgetLimit > 0 ? ` | 预算 ${plan.rootBudgetUsed}/${plan.rootBudgetLimit}` : "";
	const header = `研究计划：${plan.title} (\`${plan.planId}\`)\n状态：${plan.status} | 工单：${done}/${plan.tickets.length}${budget}`;
	if (plan.tickets.length === 0) return `${header}\n暂无工单记录。`;
	return `${header}\n${plan.tickets.map(formatTicketLine).join("\n")}`;
}

function formatPlanList(plans: readonly ResearchPlanSnapshot[]): string {
	if (plans.length === 0) {
		return "当前项目暂无研究计划（Swarm 账本为空）。\n使用 `/swarm <研究目标>` 发起新的多 Bot 科研协作。";
	}
	const lines = plans.map((plan) => {
		const done = plan.tickets.filter((t) => t.status === "done").length;
		const blocked = plan.tickets.filter((t) => t.status === "blocked").length;
		const extra = blocked > 0 ? `，阻塞 ${blocked}` : "";
		return `- \`${plan.planId}\` [${plan.status}] ${plan.title}（完成 ${done}/${plan.tickets.length}${extra}）`;
	});
	return `当前项目研究计划（共 ${plans.length} 项）：\n${lines.join("\n")}\n查看详情：\`/swarm status <planId>\``;
}

async function renderSwarmStatus(ctx: NshHostContext, cwd: string, planId?: string): Promise<string> {
	const handlers = createResearchPlanHandlers(ctx);
	if (planId) {
		const res = (await handlers["researchPlans.get"]?.({ planId })) as ResearchPlansGetResult | undefined;
		return res?.plan ? formatPlanDetail(res.plan) : `未找到研究计划：\`${planId}\``;
	}
	const res = (await handlers["researchPlans.list"]?.({ projectDir: cwd })) as
		| ResearchPlansListResult
		| undefined;
	return formatPlanList(res?.plans ?? []);
}

async function hasExtensionSwarmCommand(
	sessions: NonNullable<NshHostContext["backend"]["sessions"]>,
	sessionId: string,
): Promise<boolean> {
	const raw = await sessions.listSlashCommands?.(sessionId).catch(() => undefined);
	return (raw ?? []).some(
		(cmd) => cmd.source === "extension" && cmd.name.trim().replace(/^\/+/u, "").toLowerCase() === "swarm",
	);
}

export async function resolveSwarmSlash(
	ctx: NshHostContext,
	sessions: NonNullable<NshHostContext["backend"]["sessions"]>,
	sessionId: string,
	cwd: string,
	text: string,
	messageId: string,
): Promise<SwarmSlashFallbackResult> {
	const match = SWARM_CMD_RE.exec(text.trim());
	if (!match) return { handled: false, text };
	if (await hasExtensionSwarmCommand(sessions, sessionId)) return { handled: false, text };

	const rawArgs = (match[1] ?? "").trim();
	const finishLocal = (output: string): SwarmSlashFallbackResult => {
		finishLocalSlashCommand(ctx, sessionId, text, messageId, output);
		return { handled: true, messageId };
	};
	if (!rawArgs) return finishLocal(SWARM_HELP_TEXT);

	const firstSpace = rawArgs.search(/\s/u);
	const sub = (firstSpace === -1 ? rawArgs : rawArgs.slice(0, firstSpace)).toLowerCase();
	const rest = firstSpace === -1 ? "" : rawArgs.slice(firstSpace).trim();

	if (sub === "help" || sub === "-h" || sub === "--help") return finishLocal(SWARM_HELP_TEXT);
	if (sub === "status" || sub === "list") {
		const planId = rest ? validateSwarmPlanId(rest) : undefined;
		return finishLocal(await renderSwarmStatus(ctx, cwd, planId));
	}
	if (sub === "recover" || sub === "resume") {
		return { handled: false, text: buildRecoverPrompt(rest ? validateSwarmPlanId(rest) : undefined) };
	}
	if (sub === "handoff") {
		return { handled: false, text: buildHandoffPrompt(rest ? validateSwarmPlanId(rest) : undefined) };
	}
	const goal = sanitizeSwarmGoal(rawArgs);
	if (!goal) return finishLocal(SWARM_HELP_TEXT);
	return { handled: false, text: buildCoordinatorPrompt(goal) };
}
