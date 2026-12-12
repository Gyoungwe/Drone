import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { suggestPatternForHome } from "@gyoungwe/drone-contracts/permissions";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const WINDOWS_SHELL_DRIVE = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i;

/** Git Bash / MSYS / Cygwin / WSL 的盘符路径（`/c/x`、`/mnt/c/x`）→ `C:\x`，照 Pi 在 Windows 上的规整。 */
function windowsShellPath(path: string): string {
	if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return path;
	const match = WINDOWS_SHELL_DRIVE.exec(path);
	if (!match) return path;
	const [, drive = "", rest = ""] = match;
	return `${drive.toUpperCase()}:\\${rest.replaceAll("/", "\\")}`;
}

/**
 * 路径工具实际落盘的位置：照 Pi 文件工具的 resolveToCwd 规整（特殊空格、开头的 `@`、Windows 上的
 * `/c/x` 盘符写法、`~`、file:// 网址），再整体 resolve（收掉 `..`），免得 `~/x`、`@../x`、`/a/b/../x`
 * 按字面判在项目内或命中记住的目录键、实际却写到别处（T727 评审、复审）。
 * 相对路径没有基准时返回 null。非法 file:// 网址照 Pi 抛错（闸门报错即拦下）。
 */
export function toolTargetPath(raw: string, base: string | undefined): string | null {
	const windows = process.platform === "win32";
	const paths = windows ? win32 : posix;
	let path = raw.replaceAll(UNICODE_SPACES, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (windows) path = windowsShellPath(path);
	if (path === "~") path = homedir();
	else if (path.startsWith("~/") || (windows && path.startsWith("~\\")))
		path = paths.join(homedir(), path.slice(2));
	if (path.startsWith("file://")) path = fileURLToPath(path);
	if (paths.isAbsolute(path)) return paths.resolve(path);
	return base === undefined ? null : paths.resolve(base, path);
}

export const suggestPattern = (tool: string, input: Record<string, unknown>) =>
	suggestPatternForHome(tool, input, homedir());
