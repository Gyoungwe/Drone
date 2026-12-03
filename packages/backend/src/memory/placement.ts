import { homedir } from "node:os";
import { resolve } from "node:path";

/**
 * 日常空间（没打开项目时所有会话的固定 cwd）：与 desktop/src/main/daily.ts 的 getDailyDir 同一个位置。
 * 约定里面不放 `.pi` 文件夹（放了会让日常空间需要信任确认），所以这里项目层不可用。
 */
export function dailyWorkspaceDir(home: string = homedir()): string {
	return resolve(home, ".drone", "daily");
}

/** 这个工作目录能不能用项目层记忆：没有工作目录或是日常空间时不能。 */
export function projectLayerAvailable(cwd: string | null | undefined): cwd is string {
	return !!cwd && resolve(cwd) !== dailyWorkspaceDir();
}
