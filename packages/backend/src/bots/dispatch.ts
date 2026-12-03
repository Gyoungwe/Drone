import { type BotMemoryAccess, type BotMemoryMode, PROTECTED_KNOWLEDGE_AGENTS } from "@drone/shared";
import { MEMORY_TOOL_NAMES } from "../memory/author";
import type { PermissionRequestMeta } from "../permissions/gate";
import type { DefaultResourceLoader } from "../session-engine/sdk";
import type { SubagentDefinition } from "../tools/subagent/agents";
import { allowedSkills, botEnabled, botMemoryAccess } from "./definition";
import { KEYCHAIN_DRAFT_REASON, REVIEW_BOT_ID, SCOUT_BOT_ID } from "./identity";
import type { BotDispatchHost, BotIdentity, BotRunDeps } from "./run-tracker";

/** 子智能体所需工具预检：缺失或要求嵌套派发时整体拒绝，不扩权。 */
export function assertSubagentTools(available: readonly string[], required: readonly string[] = []): void {
	const missing = required.filter(
		(name) => !available.includes(name) || name === "subagent" || name.startsWith("subagent_"),
	);
	if (missing.length)
		throw new Error(
			`subagent-capability-mismatch: missing required tools: ${missing.join(", ")}. Select a suitable existing agent or collect data in the parent; no permissions were expanded.`,
		);
}

/**
 * 运行器总会交给子会话的宿主工具（提示词要求它们用）；定义的 `tools:` 不列也加上。
 * handoff_report 只在有 bot 身份的子会话里有定义（scout 等没有这个工具，名字在白名单里也拿不到）。
 */
const ALWAYS_CHILD_TOOLS = ["set_status", "contact_supervisor", "handoff_report"] as const;

/**
 * 有 bot 身份的子会话（scout 除外）总能拿到 pi-core 只读入口的 memory_save（T661/T756）；定义的 `tools:`
 * 不列也加上。能读写哪层由身份应答里的 access 决定（见 childMemoryAccess）。
 */
const hasBotMemory = (bot: SubagentDefinition["bot"]) => !!bot && bot.id !== SCOUT_BOT_ID;

/**
 * 交给 SDK 的子会话工具白名单：剔除嵌套派发（subagent / subagent_*），再无条件补上上面几个，不重复；
 * 有 bot 身份的定义再补上记忆工具（scout 与没有身份的定义白名单不变）。
 */
export function childToolAllowlist(tools: readonly string[], bot?: SubagentDefinition["bot"]): string[] {
	const allowed = tools.filter((name) => name !== "subagent" && !name.startsWith("subagent_"));
	return [...new Set([...allowed, ...ALWAYS_CHILD_TOOLS, ...(hasBotMemory(bot) ? MEMORY_TOOL_NAMES : [])])];
}

type ChildSkillOptions = Pick<
	ConstructorParameters<typeof DefaultResourceLoader>[0],
	"noSkills" | "skillsOverride"
>;

/**
 * 子会话的技能（交给 DefaultResourceLoader）：缺省不加载技能（与原来相同，含 scout 与没有身份的定义）；
 * bot 定义写了非空的 `skills:` 才加载，且只留这些（项目里的只在项目受信任时，由子会话的 SettingsManager 决定）。
 */
export function childSkills(bot: SubagentDefinition["bot"]): ChildSkillOptions {
	const allow = bot?.skills;
	if (!allow?.length) return { noSkills: true };
	return { skillsOverride: (base) => ({ ...base, skills: allowedSkills(base.skills, allow) }) };
}

/**
 * 子 bot 应答给 pi-core 的记忆开放程度：两层都显式写出（pi-core 对没写的层按 readwrite 处理）；
 * 审核 bot（按编号认）两层最多只读，结论只走回报（定稿「独立性」）。
 */
export function childMemoryAccess(bot: SubagentDefinition["bot"]): BotMemoryAccess {
	const access = botMemoryAccess(bot);
	const cap = (mode: BotMemoryMode): BotMemoryMode =>
		bot?.id === REVIEW_BOT_ID && mode === "readwrite" ? "read" : mode;
	return { project: cap(access.project ?? "readwrite"), global: cap(access.global ?? "readwrite") };
}

/** 派发拒绝的稳定原因码（错误文本以它开头）。 */
const BOT_DISPATCH_REFUSALS = {
	unapproved: "bot-needs-approval",
	invalid: "bot-definition-invalid",
	conflict: "bot-definition-conflict",
	draft: "bot-draft",
	keychain: "bot-keychain-unavailable",
	main: "bot-main-not-dispatchable",
	disabled: "bot-disabled",
} as const;

function refusal(agent: SubagentDefinition): string | undefined {
	const bot = agent.bot;
	if (!bot) return undefined;
	const codes = bot.issues.map((issue) => issue.code).join(", ");
	if (bot.main)
		return `${BOT_DISPATCH_REFUSALS.main}: "${agent.name}" is the main bot (the conversation itself).`;
	if (!botEnabled(bot))
		return `${BOT_DISPATCH_REFUSALS.disabled}: "${agent.name}" (${bot.id}) is turned off by the user and cannot run.`;
	if (bot.state === "draft" && bot.issues.some((issue) => issue.params?.reason === KEYCHAIN_DRAFT_REASON))
		return `${BOT_DISPATCH_REFUSALS.keychain}: "${agent.name}" (${bot.id}) cannot run: this computer has no usable system keychain, so Drone cannot verify the review records of analysis results.`;
	if (bot.state === "draft")
		return `${BOT_DISPATCH_REFUSALS.draft}: "${agent.name}" (${bot.id}) is a draft and cannot run yet.`;
	if (bot.state === "invalid")
		return `${BOT_DISPATCH_REFUSALS.invalid}: "${agent.name}" (${bot.id}) has errors: ${codes}.`;
	if (bot.state === "conflict")
		return `${BOT_DISPATCH_REFUSALS.conflict}: "${agent.name}" (${bot.id}) clashes with another definition: ${codes}.`;
	return undefined;
}

/** 宿主到界面的确认通道（会话的权限审批坞）；`explicit` 让它不走任何「总是允许」捷径。 */
export interface BotConfirmChannel {
	confirm(title: string, message: string, meta?: PermissionRequestMeta): Promise<boolean>;
}

export interface BotConfirmDeps extends BotRunDeps {
	gate?: BotConfirmChannel;
}

function needsConfirmation(agent: SubagentDefinition, deps: BotConfirmDeps): boolean {
	const bot = agent.bot;
	if (!bot || bot.approval === "builtin") return false;
	return !deps.bots?.confirmations.has(agent.path, bot.digest);
}

/** 定义里的文本进确认窗前压成一行：换行、控制符与双向控制符能在窗里伪造「来源」等行。 */
const oneLine = (text: string, max = 200) => {
	const flat = text.replace(/[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** 确认窗里列出定义中会放宽默认的字段：自动放行、第三方插件与技能、无人值守的例行任务、指定模型。 */
function accessLines(agent: SubagentDefinition): string[] {
	const bot = agent.bot;
	const routines = (bot?.schedule ?? [])
		.filter((entry) => entry.enabled)
		.map(
			(entry) =>
				`${entry.name} (${entry.frequency} ${entry.time}${entry.project ? ` in ${entry.project}` : ""})`,
		);
	return [
		...(bot?.permission === "full"
			? ["Permission: full (auto-allows routine tool confirmations; irreversible actions still ask)"]
			: []),
		...(bot?.extensions?.length ? [`Extensions: ${oneLine(bot.extensions.join(", "), 1000)}`] : []),
		...(bot?.skills?.length ? [`Skills: ${oneLine(bot.skills.join(", "), 1000)}`] : []),
		...(routines.length
			? [`Schedule: ${oneLine(routines.join("; "), 1000)} (runs on its own while background jobs are on)`]
			: []),
		...(agent.model ? [`Model: ${oneLine(agent.model, 200)}`] : []),
	];
}

function confirmationText(agent: SubagentDefinition, digest: string, extra: string | undefined) {
	const bot = agent.bot;
	const name = oneLine(agent.name, 80);
	const lines = [
		`Name: ${name}`,
		`Source: ${agent.source === "project" ? "this project's .pi/agents" : "your user-level agents folder"}`,
		`File: ${oneLine(agent.path ?? "(unknown)", 1000)}`,
		`Content SHA-256: ${digest}`,
		`Tools: ${oneLine(agent.tools.join(", "), 2000) || "(none)"}`,
		...accessLines(agent),
		...(bot?.confirmedBefore ? ["You confirmed this exact content before."] : []),
		...(extra ? [extra] : []),
		"Only confirm a bot you created or trust. Drone asks again whenever the file changes (and after each app start when the system keychain is unavailable).",
	];
	return {
		title: `Run bot "${name}" from its definition file? (${digest.slice(0, 12)})`,
		message: lines.join("\n"),
	};
}

/**
 * 非自带定义第一次派发某个（路径, 摘要）时，经宿主确认通道当场问用户（不受权限模式影响；
 * 模型与插件都答不了）。以前的启动里确认过、落盘记录签名有效且摘要一致的不再问（recall）。
 * 同意 → 记入已确认集合（可用时签名落盘）；拒绝、没有通道、没有确认集合 → bot-needs-approval。
 */
export async function confirmBotIfNeeded(
	agent: SubagentDefinition,
	deps: BotConfirmDeps,
	extra?: string,
): Promise<void> {
	if (!needsConfirmation(agent, deps)) return;
	const digest = agent.bot?.digest;
	if (digest && agent.path && (await deps.bots?.confirmations.recall?.(agent.path, digest))) return;
	const reason = `${BOT_DISPATCH_REFUSALS.unapproved}: "${agent.name}" (${agent.bot?.id}) has not been confirmed by the user`;
	if (!digest || !agent.path || !deps.bots || !deps.gate)
		throw new Error(`${reason}; no confirmation channel is available.`);
	const { title, message } = confirmationText(agent, digest, extra);
	const allowed = await deps.gate.confirm(title, message, { kind: "bot-definition", explicit: true });
	if (!allowed) throw new Error(`${reason}; the user did not confirm it. Do not retry another way.`);
	await deps.bots.confirm(agent.path, digest);
}

/**
 * 运行器、模型派发（subagent 工具）与面板派发共用的派发前判定：工具预检、受保护身份、
 * 定义状态（有错 / 冲突 / 草稿 / 主 bot 拒绝并给原因码），以及非自带定义的当场确认。
 */
export async function assertBotDispatchable(
	agent: SubagentDefinition,
	requiredTools: readonly string[] = [],
	deps: BotConfirmDeps = {},
): Promise<SubagentDefinition> {
	assertSubagentTools(agent.tools, requiredTools);
	if (PROTECTED_KNOWLEDGE_AGENTS.some((item) => item.name === agent.name))
		throw new Error(
			"Knowledge specialists use research_delegate_knowledge and its capability broker, not the generic subagent runner",
		);
	return assertBotReady(agent, deps);
}

/** 只查定义状态并在需要时当场确认（不查工具与受保护身份）。 */
export async function assertBotReady(
	agent: SubagentDefinition,
	deps: BotConfirmDeps = {},
	extra?: string,
): Promise<SubagentDefinition> {
	const reason = refusal(agent);
	if (reason) throw new Error(reason);
	await confirmBotIfNeeded(agent, deps, extra);
	return agent;
}

const PROJECT_NOTE =
	"It comes from this project's .pi/agents (the project is trusted): its instructions will run in an isolated session.";

/**
 * 模型派发（subagent 工具）在启动任何模型前整批判定：状态不可派发的整批拒绝；需要确认的逐个当场确认。
 */
export async function confirmBotsForDispatch(
	agents: readonly SubagentDefinition[],
	deps: BotConfirmDeps,
): Promise<void> {
	for (const agent of agents) {
		const reason = refusal(agent);
		if (reason) throw new Error(reason);
	}
	for (const agent of agents)
		await confirmBotIfNeeded(agent, deps, agent.source === "project" ? PROJECT_NOTE : undefined);
}

/**
 * 子会话权限闸门的宿主根：这次工作唯一免询问的写入根
 * （分析 bot 的结果目录，只对 write / edit 生效，bash 照常；见 permissions/extension 的任务目录授权）。
 */
export function childGateRoots(bots: BotDispatchHost | undefined) {
	return {
		taskWriteRoots: (sessionId: string | undefined) => bots?.runs.resultDirs(sessionId),
	};
}
