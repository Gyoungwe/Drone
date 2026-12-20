import { join, resolve, sep } from "node:path";
import { caseFolder, matchTextFor } from "@gyoungwe/drone-contracts/permissions";
import { toolTargetPath } from "./paths.ts";
import { canonicalTarget } from "./task-consent.ts";

export const BOT_APPROVALS_FILE = "bot-approvals.json";

/**
 * bot 与记忆的写入闸门（与会话权限模式无关，完全放行模式下也生效）：
 * - 工具输入里直接写出确认记录文件名 bot-approvals 的：拦下（防篡改，提示性，可被绕过，见下）；
 * - write / edit 落在记忆文件夹：直接拦下，提示改用记忆工具（T727，不再问用户；见 isMemoryPath）。
 * 写 bot 定义目录不在这里问（T690）：「只有用户能建 bot」的边界是派发时按内容摘要确认（bots/dispatch.ts），
 * 写进去的定义不经用户确认就派不出去；写本身按常规权限规则求值。
 */
const MEMORY_WRITE_TOOLS = new Set(["write", "edit"]);
const RECORD_NAME = BOT_APPROVALS_FILE.toLowerCase().replace(/\.json$/, "");

// Both sides are resolved absolute paths. A plain prefix test, because Windows `path.relative` ignores case
// and would override the filesystem case probe below (#548).
function inside(root: string, target: string): boolean {
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return target.length > prefix.length && target.startsWith(prefix);
}

async function canonical(path: string): Promise<string> {
	try {
		return await canonicalTarget(path);
	} catch {
		return resolve(path);
	}
}

// Fold case only where the candidate's filesystem really ignores it (APFS/NTFS, or Linux mounting them,
// CIFS, ext4 casefold); on case-sensitive volumes `/var/lib/Drone` is not `/var/lib/drone` (#548).
function insideFolded(root: string, candidate: string): boolean {
	const fold = caseFolder(candidate);
	return inside(fold(root), fold(candidate));
}

/**
 * 记忆文件夹（T661）：任一项目的 `.pi/memory`、`.pi/pi-core/memory`，以及程序数据目录下的
 * `<agentDir>/memory`（观察库）与 `<agentDir>/pi-core/memory`（pi-core 全局记忆）。
 * write / edit 落在这里一律拦下（记忆工具会记作者、能撤销）。
 */
// Name pattern, not tied to a real root: always case-insensitive (a `.PI/Memory` folder is never a legitimate target).
function isProjectMemoryPath(path: string): boolean {
	const parts = path.replaceAll("\\", "/").toLowerCase().split("/");
	return parts.some(
		(part, index) =>
			part === ".pi" &&
			(parts[index + 1] === "memory" || (parts[index + 1] === "pi-core" && parts[index + 2] === "memory")),
	);
}

async function isMemoryPath(agentDir: string, path: string): Promise<boolean> {
	const target = await canonical(path);
	const dirs = [resolve(agentDir), await canonical(agentDir)];
	const roots = dirs.flatMap((dir) => [join(dir, "memory"), join(dir, "pi-core", "memory")]);
	if (roots.some((root) => [target, resolve(path)].some((candidate) => insideFolded(root, candidate))))
		return true;
	return isProjectMemoryPath(resolve(path)) || isProjectMemoryPath(target);
}

/**
 * 工具调用里任何位置提到确认记录文件即拦下。只是提示性的：变量拼名、通配符等都能绕过；
 * 绕过它也只能改摘要、改不出有效签名，所以不能让定义变得可派发。
 */
export function touchesBotApprovalRecord(toolName: string, input: Record<string, unknown>): boolean {
	const text = (matchTextFor(toolName, input) ?? JSON.stringify(input)).toLowerCase();
	return text.includes(RECORD_NAME);
}

/** 权限闸门的入口：从 tool_call 事件取参数。 */
export function guardBotToolCall(
	event: { toolName: string; input?: unknown },
	ctx: { cwd?: string },
	agentDir: string,
	projectRoot: string | null,
): ReturnType<typeof guardBotDefinitions> {
	const input =
		event.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : {};
	return guardBotDefinitions(event.toolName, input, agentDir, projectRoot ?? ctx.cwd);
}

/** 返回 undefined = 不归这一层管（交给常规求值链）；返回 block 结果 = 拦下。 */
export async function guardBotDefinitions(
	toolName: string,
	input: Record<string, unknown>,
	agentDir: string,
	base: string | undefined,
): Promise<{ block: true; reason: string } | undefined> {
	if (touchesBotApprovalRecord(toolName, input))
		return {
			block: true,
			reason: `Blocked: ${BOT_APPROVALS_FILE} holds the user's bot confirmations; tools must not touch it.`,
		};
	if (!MEMORY_WRITE_TOOLS.has(toolName)) return undefined;
	const raw = typeof input.path === "string" ? input.path : "";
	if (!raw) return undefined;
	// Where Pi's write/edit actually lands (`~`, a leading `@`, file:// URLs), not the literal spelling.
	const path = toolTargetPath(raw, base ?? process.cwd()) ?? resolve(raw);
	if (!(await isMemoryPath(agentDir, path))) return undefined;
	return {
		block: true,
		reason: `Blocked: this ${toolName} writes a memory file directly (${path}). Use memory_save instead (it records the author and can be undone). If you do not have that tool, leave memory unchanged. Do not retry another way.`,
	};
}
