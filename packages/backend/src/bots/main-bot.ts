import type { ModelRuntime } from "../session-engine/sdk";
import { resolveModel } from "../tools/subagent/runner";
import type { BotEntry } from "./catalog";
import type { BotRuntime } from "./runtime";

/** 主 bot 岗位说明在系统提示词里的标题（测试与排障按它定位）。 */
export const MAIN_BOT_PROMPT_HEADING = "## Main bot role";

/**
 * 主 bot 的岗位说明：叠在系统提示词的追加段末尾（桌面端说明、回复语言、项目记忆索引之后），
 * 每轮的 harness 层仍在它之后由 before_agent_start 追加。没有可用的主 bot 定义时为空。
 */
export function mainBotPromptLayer(main: BotEntry | undefined): string[] {
	const prompt = main?.systemPrompt.trim();
	return prompt ? [`${MAIN_BOT_PROMPT_HEADING} (${main?.name})\n\n${prompt}`] : [];
}

/** 主会话读主 bot 定义的来源（BotRuntime）。 */
export type MainBotSource = Pick<BotRuntime, "mainBot">;

/** 主会话的岗位说明层：主会话构造时调一次（只读打开的子会话记录不叠）。 */
export async function mainBotPrompt(bots: MainBotSource | undefined): Promise<string[]> {
	return mainBotPromptLayer(await bots?.mainBot());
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
