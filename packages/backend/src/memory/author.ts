/**
 * 记忆的作者、类型与层（T661）。作者由宿主从会话身份得到，绝不作为工具参数；落盘用一个字符串：
 * - `bot:<id>`：某个 bot（T657 的不变编号）；`user`：用户（只经主窗口主框架的 IPC 进来）；
 * - `system`：钩子自动捕获的观察（不属于任何 bot，bot 不能改删，只有用户能删）；
 * - 空（NULL / 文件头没有）：早期记录（迁移前的旧数据，不猜），审核时当作待核对的判断。
 */
export type MemoryAuthor = string | null;
export const USER_AUTHOR = "user";
const SYSTEM_AUTHOR = "system";
export type MemoryClaim = "fact" | "judgment";
export function authorKind(author: MemoryAuthor): "bot" | "user" | "system" | "legacy" {
	if (!author) return "legacy";
	if (author === USER_AUTHOR) return "user";
	if (author === SYSTEM_AUTHOR) return "system";
	return "bot";
}

export function botIdOf(author: MemoryAuthor): string | undefined {
	return author?.startsWith("bot:") ? author.slice(4) : undefined;
}
