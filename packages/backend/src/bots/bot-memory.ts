import { type BotMemoryAccess, DEFAULT_BOT_MEMORY_ACCESS } from "@drone/shared";
import type { MemoryLayer } from "../memory/author";

/** 按 bot 定义的记忆开放程度能读的观察记忆层（off 的层不召回）。 */
export function readableLayers(access: BotMemoryAccess): MemoryLayer[] {
	return (["project", "global"] as const).filter((layer) => access[layer] !== "off");
}

/** 主会话能读的层：按主 bot 定义的记忆开放程度（每次读取时取，定义改了即时生效）。 */
export function mainReadableLayers(bots: Pick<MainBotIdentity, "mainBot">) {
	return async (): Promise<MemoryLayer[]> =>
		readableLayers((await bots.mainBot())?.bot.memoryAccess ?? DEFAULT_BOT_MEMORY_ACCESS);
}

type MainBotIdentity = {
	mainBot(): Promise<{ bot: { memoryAccess?: BotMemoryAccess } } | undefined>;
};
