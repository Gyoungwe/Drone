import { type BotMemoryAccess, DEFAULT_BOT_MEMORY_ACCESS } from "@drone/shared";
import { botAuthor, MEMORY_TOOL_NAMES, type MemoryLayer, USER_AUTHOR } from "../memory/author";
import { memoryLedger } from "../memory/ledger";
import { type MemoryPlacementJudge, projectLayerAvailable } from "../memory/placement";
import type { MemoryStore } from "../memory/store";
import { MAX_GLOBAL_INDEX_LINES, MEMORY_TYPES, memoryIndexPrompt } from "../project/project-memory";
import type { ToolDefinition } from "../session-engine/sdk";
import { makeMemoryNoteTool } from "../tools/memory-note";
import { type MemoryToolHost, type MemoryWriter, makeOwnedMemorySaveTool } from "../tools/memory-save";
import { MAIN_BOT_ID } from "./identity";
import type { BotIdentity } from "./run-tracker";

/** 有 bot 身份的子会话总能拿到的记忆工具（scout 与没有身份的定义不注册它们，白名单里多出的名字无效）。 */
export const CHILD_MEMORY_TOOLS = MEMORY_TOOL_NAMES;

/**
 * 某个 bot 的全局记忆索引：它自己写的、用户写的、早期记录；同格式、最多 50 行。
 * 被外部改过的条目照样列出并标明（作者无从核实），不由宿主静默丢弃。
 */
export function globalMemoryIndexPrompt(store: MemoryStore | undefined, botId: string): string[] {
	if (!store) return [];
	const own = botAuthor(botId);
	const entries = memoryLedger(store)
		.listFiles("global", null)
		.filter((entry) => !entry.author || entry.author === own || entry.author === USER_AUTHOR)
		.sort(
			(a, b) => MEMORY_TYPES.indexOf(a.type) - MEMORY_TYPES.indexOf(b.type) || a.name.localeCompare(b.name),
		);
	if (!entries.length) return [];
	const lines = entries.map((entry) => {
		const tags = [entry.author, entry.claim, entry.externallyModified ? "changed outside Drone" : undefined];
		const suffix = tags.filter(Boolean).join(", ");
		return `- [${entry.name}](${entry.file}) — ${entry.type}: ${entry.description}${suffix ? ` [${suffix}]` : ""}`;
	});
	const shown = lines.slice(0, MAX_GLOBAL_INDEX_LINES);
	const more = lines.length > shown.length ? `\n…另有 ${lines.length - shown.length} 条` : "";
	return [
		`全局记忆索引（跨项目通用，与项目记忆分开；正文用 memory_save action="read" layer="global" 读取）：\n${shown.join("\n")}${more}`,
	];
}

/** 主会话（主 bot）的全局记忆索引（trust-loader 在受信任项目里叠在项目记忆索引之后）。 */
export function mainGlobalMemoryIndex(store: MemoryStore | undefined): string[] {
	return globalMemoryIndexPrompt(store, MAIN_BOT_ID);
}

/** 按 bot 定义的记忆开放程度能读的层（off 的层不读、不注入索引）。 */
export function readableLayers(access: BotMemoryAccess): MemoryLayer[] {
	return (["project", "global"] as const).filter((layer) => access[layer] !== "off");
}

/** 主会话能读的层：按主 bot 定义的记忆开放程度（每次读取时取，定义改了即时生效）。 */
export function mainReadableLayers(bots: Pick<MainBotIdentity, "mainBot">) {
	return async (): Promise<MemoryLayer[]> =>
		readableLayers((await bots.mainBot())?.bot.memoryAccess ?? DEFAULT_BOT_MEMORY_ACCESS);
}

type MainBotIdentity = {
	identityForSession(sessionId: string): Promise<BotIdentity | undefined>;
	mainBot(): Promise<{ bot: { memory?: MemoryLayer; memoryAccess?: BotMemoryAccess } } | undefined>;
	memoryPlacement?(): MemoryPlacementJudge | undefined;
};

/** 主会话的记忆写入工具：作者 = 会话身份（主会话是主 bot），默认层与两层开放程度 = 主 bot 定义的。 */
export function sessionMemoryTools(store: MemoryStore | undefined, bots?: MainBotIdentity): ToolDefinition[] {
	const place = bots?.memoryPlacement?.();
	const host: MemoryToolHost = {
		store: () => store,
		...(place ? { place } : {}),
		writer: async (sessionId): Promise<MemoryWriter | undefined> => {
			const identity = await bots?.identityForSession(sessionId);
			if (!identity) return undefined;
			const main = identity.role === "main" ? await bots?.mainBot() : undefined;
			return {
				author: botAuthor(identity.botId),
				...(main?.bot.memory ? { botDefault: main.bot.memory } : {}),
				...(main?.bot.memoryAccess ? { access: main.bot.memoryAccess } : {}),
			};
		},
	};
	return [makeOwnedMemorySaveTool(host) as ToolDefinition, makeMemoryNoteTool(host) as ToolDefinition];
}

type TrustCtx = { isProjectTrusted?: () => boolean };
const trusted = (ctx: unknown) => (ctx as TrustCtx).isProjectTrusted?.() === true;

/** 子会话读记忆工具的门禁（与主会话扩展同口径）：不受信任或本项目记忆已关闭时不可用。 */
export function memoryUsable(store: MemoryStore, projectId: string) {
	return (ctx: unknown): string | null => {
		if (!trusted(ctx)) return "本项目未受信任，记忆不可用。";
		return store.isEnabled(projectId) ? null : "本项目记忆已关闭（设置 › 通用 › 本项目记忆）。";
	};
}

/**
 * 子 bot 首轮注入的索引：这个 bot 的全局索引 + 当前项目的索引（受信任且有项目时）；
 * bot 定义里关掉（off）的层不注入。
 */
export function childIndex(
	store: MemoryStore,
	bot: { id: string; access: BotMemoryAccess },
	cwd: string,
	projectTrusted: boolean,
): string {
	const projectOpen = bot.access.project !== "off" && projectTrusted && projectLayerAvailable(cwd);
	const global = bot.access.global !== "off" ? globalMemoryIndexPrompt(store, bot.id) : [];
	return [...global, ...(projectOpen ? memoryIndexPrompt(cwd) : [])].join("\n\n");
}
