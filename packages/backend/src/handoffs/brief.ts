import {
	HANDOFF_BRIEF_FIELDS,
	type HandoffBrief,
	type HandoffBriefInput,
	normalizeSubagentLaunchInputs,
} from "@drone/shared";
import { assertBotDispatchable, type BotConfirmDeps } from "../bots/dispatch";
import { SCOUT_BOT_ID } from "../bots/identity";
import type { SubagentDefinition } from "../tools/subagent/agents";
import type { WorkExtras } from "./work-extras";

/** 原因码：派给有编号的 bot 而任务书缺项或为空白（文本以它开头，后跟缺哪几项）。 */
export const BRIEF_INCOMPLETE = "handoff-brief-incomplete";

/**
 * 有编号的 bot：编号写在定义文件里（随包 bot、Bot 页建的 `bot-…`、经 Bot 页保存后写回的 `legacy-…`）。
 * scout 与编号只是宿主推导的旧定义（文件里没有 `id:`）不算：不要求任务书、没有 handoff_report，行为与今天相同。
 */
export function isNumberedBot(agent: Pick<SubagentDefinition, "bot">): boolean {
	const bot = agent.bot;
	return !!bot?.id && bot.id !== SCOUT_BOT_ID && !bot.idDerived;
}

/**
 * 任务书只约束有编号的 bot：缺项或空白抛稳定原因码；其他定义（scout、无身份的旧定义）
 * 不要求、也不使用任务书，返回 undefined，行为与没有任务书时完全相同。
 */
export function requireBrief(
	agent: Pick<SubagentDefinition, "name" | "bot">,
	input: HandoffBriefInput | undefined,
): HandoffBrief | undefined {
	if (!isNumberedBot(agent)) return undefined;
	const missing = HANDOFF_BRIEF_FIELDS.filter((field) => !input?.[field]?.trim());
	if (missing.length)
		throw new Error(
			`${BRIEF_INCOMPLETE}: "${agent.name}" is a numbered bot and needs a task brief; missing or blank: ${missing.join(", ")}.`,
		);
	const text = (field: (typeof HANDOFF_BRIEF_FIELDS)[number]) => input?.[field]?.trim() ?? "";
	return {
		goal: text("goal"),
		scope: text("scope"),
		acceptance: text("acceptance"),
		verification: text("verification"),
		deliverables: text("deliverables"),
	};
}

const HEADINGS: Record<(typeof HANDOFF_BRIEF_FIELDS)[number], string> = {
	goal: "Goal — what to answer",
	scope: "Scope — what to use",
	acceptance: "Acceptance — what counts as done",
	verification: "Verification — how it will be checked",
	deliverables: "Deliverables — what to hand back",
};

/** 宿主为这次工作写进首条消息的几节：结果目录、要复核的文件（带宿主算的哈希）、工作方案步骤原文。 */
export function workSections(work: WorkExtras | undefined): string[] {
	const { resultDir, reviewFiles } = work?.record ?? {};
	const playbook = work?.playbook;
	return [
		...(resultDir
			? [
					"## Results folder",
					`Put every result file of this work in this folder and nowhere else: ${resultDir}\nWriting inside it needs no confirmation. Only files in this folder count as this work's analysis results, and they cannot be delivered to the user until the review bot has passed them.`,
				]
			: []),
		...(reviewFiles?.length
			? [
					"## Files under review",
					`Review exactly these files. The host computed each sha256 when it handed you this work; if a file no longer matches, report it.\n${reviewFiles.map((file) => `- ${file.path} (sha256 ${file.sha256}, ${file.bytes} bytes)`).join("\n")}`,
				]
			: []),
		...(playbook
			? [
					`## Playbook: ${playbook.name}`,
					`Follow these steps in order. In the handoff_report summary, go through them by number and say for each one whether you did it.\n${playbook.steps.join("\n")}`,
				]
			: []),
	];
}

/** 子会话第一条消息：固定的小标题顺序 + 宿主写的几节 + 交回报的要求。没有任务书时就是原来的任务文字。 */
export function firstChildMessage(input: { task: string; brief?: HandoffBrief; work?: WorkExtras }): string {
	const brief = input.brief;
	if (!brief) return input.task;
	return [
		"# Task brief",
		"## Request",
		input.task,
		...HANDOFF_BRIEF_FIELDS.flatMap((field) => [`## ${HEADINGS[field]}`, brief[field]]),
		...workSections(input.work),
		"## Hand back",
		"When you are done you must call `handoff_report` once with a verdict that is exactly one of pass, issue or blocked, a short summary, and evidence. Every conclusion needs at least one evidence item (a file, a contract object, a check result, a reading receipt or a command output excerpt); each finding needs its own evidence, and findings without evidence are discarded and counted.",
	].join("\n\n");
}

/** subagent 工具的一条派发：规范化后的任务 + 原样带来的任务书输入。 */
export interface LaunchTask {
	agent: string;
	task: string;
	cwd?: string;
	required_tools?: string[];
	brief?: HandoffBriefInput;
	review_files?: string[];
	playbook?: string;
}

type RawLaunch = {
	agent?: unknown;
	task?: unknown;
	cwd?: unknown;
	brief?: HandoffBriefInput;
	review_files?: string[];
	playbook?: string;
};

/**
 * 规范化 subagent 工具参数（单个 / 并行 / 合并），并把每条的任务书与要复核的文件接回去
 * （共享的规范化函数只认旧字段）。缺 agent / task 时抛原来的错误文本。
 */
export function launchTasks(params: RawLaunch & { tasks?: RawLaunch[] }): LaunchTask[] {
	const normalized = normalizeSubagentLaunchInputs(params);
	if (normalized.length === 0 || normalized.some((item) => !item.task))
		throw new Error(
			'Missing "agent"/"task": pass { agent, task }, { tasks: [...] }, or both for merged fanout',
		);
	const sources = [params, ...(params.tasks ?? [])];
	return normalized.map((item) => {
		const source = sources.find(
			(raw) => raw.agent === item.agent && raw.task === item.task && (raw.cwd ?? undefined) === item.cwd,
		);
		return {
			...item,
			task: item.task ?? "",
			...(source?.brief ? { brief: source.brief } : {}),
			...(source?.review_files ? { review_files: source.review_files } : {}),
			...(source?.playbook ? { playbook: source.playbook } : {}),
		};
	});
}

/** subagent 工具：任一派给 bot 的任务缺任务书就整批拒绝（在任何确认窗与模型之前）。 */
export function requireBriefs(
	targets: ReadonlyArray<{ task: LaunchTask; agent: SubagentDefinition }>,
): Array<HandoffBrief | undefined> {
	return targets.map(({ task, agent }) => requireBrief(agent, task.brief));
}

/** 面板派发的一条：定义、任务、必需工具、校验过的任务书。 */
export interface BriefedTask {
	agent: SubagentDefinition;
	task: string;
	requiredTools: string[];
	brief?: HandoffBrief;
}

/** 面板派发：先校验任务书，再走统一的派发前判定（含确认窗）。 */
export async function briefedPanelTask(
	agent: SubagentDefinition,
	task: string,
	requiredTools: string[],
	brief: HandoffBriefInput | undefined,
	deps: BotConfirmDeps,
): Promise<BriefedTask> {
	const checked = requireBrief(agent, brief);
	await assertBotDispatchable(agent, requiredTools, deps);
	return { agent, task, requiredTools, ...(checked ? { brief: checked } : {}) };
}
