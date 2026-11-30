import { createHash } from "node:crypto";
import { MEMORY_ERROR_CODES } from "@drone/shared";

/**
 * 记忆的作者、类型与层（T661）。作者由宿主从会话身份得到，绝不作为工具参数；落盘用一个字符串：
 * - `bot:<id>`：某个 bot（T657 的不变编号）；`user`：用户（只经主窗口主框架的 IPC 进来）；
 * - `system`：钩子自动捕获的观察（不属于任何 bot，bot 不能改删，只有用户能删）；
 * - 空（NULL / 文件头没有）：早期记录（迁移前的旧数据，不猜），审核时当作待核对的判断。
 */
export type MemoryAuthor = string | null;
/** 操作者：同上编码；`null` = 没有会话身份的兼容入口（只能动同样没有作者的早期记录）。 */
export type MemoryActor = MemoryAuthor;

export const USER_AUTHOR = "user";
export const SYSTEM_AUTHOR = "system";
export type MemoryClaim = "fact" | "judgment";
export type MemoryLayer = "project" | "global";
/** 全局层观察在 SQLite 里的 project_id（真实项目 id 是绝对路径，不会与它相同）。 */
export const GLOBAL_PROJECT_ID = "@global";

export const botAuthor = (botId: string): string => `bot:${botId}`;

export function authorKind(author: MemoryAuthor): "bot" | "user" | "system" | "legacy" {
	if (!author) return "legacy";
	if (author === USER_AUTHOR) return "user";
	if (author === SYSTEM_AUTHOR) return "system";
	return "bot";
}

export function botIdOf(author: MemoryAuthor): string | undefined {
	return author?.startsWith("bot:") ? author.slice(4) : undefined;
}

export function isClaim(value: unknown): value is MemoryClaim {
	return value === "fact" || value === "judgment";
}

/** 写入的内容摘要（sha256）。没有密钥：只能发现「没经接口的改动」，挡不住会重算摘要的人。 */
export function contentHash(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * 只能改自己写的：用户能改任何一条；其余操作者只能改作者与自己相同、且没被外部改过的条目。
 * 系统自动记录（作者 system）因此只有用户能删；早期记录只有用户（或同样没有身份的兼容入口）能动。
 */
export function canModify(actor: MemoryActor, author: MemoryAuthor, externallyModified = false): boolean {
	if (actor === USER_AUTHOR) return true;
	return !externallyModified && actor === author;
}

export function assertCanModify(
	actor: MemoryActor,
	author: MemoryAuthor,
	externallyModified: boolean,
	what: string,
): void {
	if (canModify(actor, author, externallyModified)) return;
	const owner = externallyModified
		? "was changed outside Drone"
		: `belongs to ${author ?? "an early record"}`;
	throw new Error(
		`${MEMORY_ERROR_CODES.notYours}: ${what} ${owner}; only its author or the user can change it. Write a new entry that refers to it instead.`,
	);
}

/** 记忆读写工具的名字：主会话里常驻（不随能力路由开关），有身份的子 bot 也总能拿到。 */
export const MEMORY_TOOL_NAMES = ["memory_save", "memory_note", "memory_search", "memory_get"] as const;
