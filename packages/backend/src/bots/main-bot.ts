import { join } from "node:path";
import type { BotMemoryAccess } from "@drone/shared";
import { DISPATCH_FILE } from "../dispatch/store";
import { verifiedPlaybookFile } from "../handoffs/playbooks";
import { HANDOFFS_DIR } from "../handoffs/store";
import { createLogger } from "../log";
import type { ModelRuntime } from "../session-engine/sdk";
import { resolveModel } from "../tools/subagent/runner";
import type { BotEntry } from "./catalog";
import type { BotRuntime } from "./runtime";

const log = createLogger("main-bot");

/** 主 bot 岗位说明在系统提示词里的标题（测试与排障按它定位）。 */
export const MAIN_BOT_PROMPT_HEADING = "## Main bot role";
/** 追赶摘要方案要读的两份记录（只读）：有这份方案时岗位说明里给出位置。 */
const CATCH_UP_PLAYBOOK = "main-catch-up";

/** 主 bot 的一份工作方案：名字与随包文件路径（清单核对过）。 */
export interface MainPlaybook {
	name: string;
	path: string;
}

/**
 * 主 bot 的岗位说明：叠在系统提示词的追加段末尾（桌面端说明、回复语言、项目记忆索引之后），
 * 每轮的 harness 层仍在它之后由 before_agent_start 追加。没有可用的主 bot 定义时为空。
 * 有工作方案时在正文后列出方案文件；有追赶摘要方案时再列出它要读的两份记录。
 */
export function mainBotPromptLayer(
	main: BotEntry | undefined,
	playbooks: readonly MainPlaybook[] = [],
	agentDir?: string,
): string[] {
	const prompt = main?.systemPrompt.trim();
	if (!prompt) return [];
	const files = playbooks.length
		? `\n\nPlaybook files (load with the read tool):\n${playbooks.map((p) => `- ${p.name}: ${p.path}`).join("\n")}`
		: "";
	const records =
		agentDir && playbooks.some((p) => p.name === CATCH_UP_PLAYBOOK)
			? `\n\nBot work records (read-only): dispatch record ${join(agentDir, DISPATCH_FILE)}; handoff records in ${join(agentDir, HANDOFFS_DIR)}`
			: "";
	return [`${MAIN_BOT_PROMPT_HEADING} (${main?.name})\n\n${prompt}${files}${records}`];
}

/** 主会话读主 bot 定义的来源（BotRuntime）。 */
export type MainBotSource = Pick<BotRuntime, "mainBot"> & Partial<Pick<BotRuntime, "bundled" | "agentDir">>;

/**
 * 自带主 bot 列出的工作方案，只认清单核对通过的随包文件；用户覆盖的主 bot 定义里写的 playbooks 一律不读
 * （免得用户文件把主会话指到任意路径）。核对不过的那份不带，记日志。
 */
async function mainPlaybooks(bots: MainBotSource, main: BotEntry | undefined): Promise<MainPlaybook[]> {
	if (!main || main.source !== "builtin" || main.bot.approval !== "builtin") return [];
	const found: MainPlaybook[] = [];
	for (const name of main.bot.playbooks ?? []) {
		try {
			found.push({ name, path: (await verifiedPlaybookFile(bots.bundled?.(), name)).path });
		} catch (error) {
			log.warn("main bot playbook not loaded", name, { error: String(error) });
		}
	}
	return found;
}

/**
 * 主会话的岗位说明层与工作方案技能文件：主会话构造时调一次（只读打开的子会话记录不叠）。
 * 方案文件作为技能交给现有技能机制（可被 read 读到、可 /skill: 调用），不注入首条消息。
 */
export async function mainBotLayers(bots: MainBotSource | undefined): Promise<{
	appendSystemPrompt: string[];
	skillPaths: string[];
	memoryAccess?: BotMemoryAccess;
	skills?: string[];
	extensions?: string[];
}> {
	const main = await bots?.mainBot();
	const playbooks = bots ? await mainPlaybooks(bots, main) : [];
	return {
		appendSystemPrompt: mainBotPromptLayer(main, playbooks, bots?.agentDir?.()),
		skillPaths: playbooks.map((playbook) => playbook.path),
		// 主 bot 定义的记忆开放程度：关掉（off）的层，主会话不注入它的记忆索引。
		...(main?.bot.memoryAccess ? { memoryAccess: main.bot.memoryAccess } : {}),
		// 主 bot 定义的技能白名单：主会话只加载这些技能（宿主追加的技能与主 bot 自带的工作方案总在）。
		...(main?.bot.skills ? { skills: [...main.bot.skills] } : {}),
		// 主 bot 定义的第三方插件白名单：主会话只加载这些第三方 Pi 包的扩展（第一方插件总在）。
		...(main?.bot.extensions ? { extensions: [...main.bot.extensions] } : {}),
	};
}

/** 主会话模型：用户当场选的优先，定义里的只是缺省；都没有时交给 SDK 默认。 */
export async function mainBotModel(
	bots: MainBotSource | undefined,
	runtime: ModelRuntime,
	picked: { provider?: string; modelId?: string },
): ReturnType<typeof resolveModel> {
	if (picked.provider && picked.modelId) return runtime.getModel(picked.provider, picked.modelId);
	return resolveModel(runtime, (await bots?.mainBot())?.model, undefined);
}
