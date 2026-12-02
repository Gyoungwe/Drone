import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { BOT_APPROVALS_FILE } from "../bots/approvals";
import type { PermissionRequestMeta } from "./gate";
import { matchTextFor } from "./pattern";
import { canonicalTarget } from "./task-consent";

/**
 * bot 与记忆的写入闸门（与会话权限模式无关，完全放行模式下也生效）：
 * - 工具输入里直接写出确认记录文件名 bot-approvals 的：拦下（防篡改，提示性，可被绕过，见下）；
 * - write / edit 落在记忆文件夹：问用户（见 isMemoryPath）。
 * 写 bot 定义目录不在这里问（T690）：「只有用户能建 bot」的边界是派发时按内容摘要确认（bots/dispatch.ts），
 * 写进去的定义不经用户确认就派不出去；写本身按常规权限规则求值。
 */
const MEMORY_WRITE_TOOLS = new Set(["write", "edit"]);
const RECORD_NAME = BOT_APPROVALS_FILE.toLowerCase().replace(/\.json$/, "");

export type BotGuardConfirm = (
	title: string,
	message: string,
	meta?: PermissionRequestMeta,
) => Promise<boolean>;

function inside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

async function canonical(path: string): Promise<string> {
	try {
		return await canonicalTarget(path);
	} catch {
		return resolve(path);
	}
}

/**
 * 记忆文件夹（T661）：任一项目的 `.pi/memory`，以及程序数据目录下的 `<agentDir>/memory`（全局记忆与观察库）。
 * write / edit 落在这里一律问用户。挡不住 bash 拼路径、直接用 sqlite3 改库；
 * 这些改动靠内容摘要在读取时标成「被外部改过」（memory/integrity.ts），不是靠这道闸门。
 */
const folded = process.platform === "darwin" || process.platform === "win32";
const fold = (path: string) => (folded ? path.toLowerCase() : path);

function isProjectMemoryPath(path: string): boolean {
	const parts = path.replaceAll("\\", "/").toLowerCase().split("/");
	return parts.some((part, index) => part === ".pi" && parts[index + 1] === "memory");
}

async function isMemoryPath(agentDir: string, path: string): Promise<boolean> {
	const target = await canonical(path);
	const roots = [join(resolve(agentDir), "memory"), join(await canonical(agentDir), "memory")];
	if (roots.some((root) => [target, resolve(path)].some((candidate) => inside(fold(root), fold(candidate)))))
		return true;
	return isProjectMemoryPath(resolve(path)) || isProjectMemoryPath(target);
}

/**
 * 工具调用里任何位置提到确认记录文件即拦下。只是提示性的：变量拼名、通配符等都能绕过；
 * 绕过它也只能改摘要、改不出有效签名（见 bots/approvals.ts），所以不能让定义变得可派发。
 */
export function touchesBotApprovalRecord(toolName: string, input: Record<string, unknown>): boolean {
	const text = (matchTextFor(toolName, input) ?? JSON.stringify(input)).toLowerCase();
	return text.includes(RECORD_NAME);
}

export interface BotGuardOptions {
	/** 直写记忆文件的确认通道（缺省用 confirm）：bot 的 full 权限自动放行常规确认时，这一问仍交给用户。 */
	memoryWriteConfirm?: BotGuardConfirm;
}

/** 权限闸门的入口：从 tool_call 事件取参数，确认通道缺省回退会话 UI。 */
export function guardBotToolCall(
	event: { toolName: string; input?: unknown },
	ctx: { cwd?: string; ui: { confirm(title: string, message: string): Promise<boolean> } },
	agentDir: string,
	projectRoot: string | null,
	options?: BotGuardOptions & { confirm?: BotGuardConfirm },
): ReturnType<typeof guardBotDefinitions> {
	const input =
		event.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : {};
	return guardBotDefinitions(
		event.toolName,
		input,
		agentDir,
		projectRoot ?? ctx.cwd,
		options?.memoryWriteConfirm ?? options?.confirm ?? ((t, m) => ctx.ui.confirm(t, m)),
	);
}

/**
 * 返回 undefined = 不归这一层管（交给常规求值链）；返回 block 结果 = 拦下；
 * 返回 "allowed" = 用户在这里已明确同意（常规链不再二次询问）。
 */
export async function guardBotDefinitions(
	toolName: string,
	input: Record<string, unknown>,
	agentDir: string,
	base: string | undefined,
	confirm: BotGuardConfirm,
): Promise<{ block: true; reason: string } | "allowed" | undefined> {
	if (touchesBotApprovalRecord(toolName, input))
		return {
			block: true,
			reason: `Blocked: ${BOT_APPROVALS_FILE} holds the user's bot confirmations; tools must not touch it.`,
		};
	if (!MEMORY_WRITE_TOOLS.has(toolName)) return undefined;
	const raw = typeof input.path === "string" ? input.path : "";
	if (!raw) return undefined;
	const path = isAbsolute(raw) ? raw : base ? resolve(base, raw) : resolve(raw);
	if (!(await isMemoryPath(agentDir, path))) return undefined;
	const message = `This ${toolName} writes a memory file directly (${path}), bypassing the memory tools: it would not record an author or a revision and cannot be undone from the memory page. Drone will mark the entry as changed outside Drone.`;
	let allowed = false;
	try {
		allowed = await confirm(`${toolName}: a memory file ${path}`, message, { kind: "path" });
	} catch {
		allowed = false;
	}
	if (allowed) return "allowed";
	return {
		block: true,
		reason: `User denied this ${toolName} of a memory file (${path}). Use memory_save / memory_note instead; do not retry another way.`,
	};
}
