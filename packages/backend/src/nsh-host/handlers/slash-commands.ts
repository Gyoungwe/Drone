import type { SlashCommandInfo as SharedSlashCommandInfo } from "@drone/shared";
import { collectEnabledPluginSlashCommands } from "../../plugins/plugin-slash-commands";
import { type NshHostContext, NshHostError, type RpcHandler, type SlashCommandInfo } from "../types";

const COMMON_BUILTIN_COMMANDS: readonly SlashCommandInfo[] = [
	{
		name: "compact",
		description: "压缩当前对话上下文",
		source: "builtin",
		argumentHint: "[focus]",
	},
	{
		name: "reload",
		description: "重载扩展/技能/MCP 配置",
		source: "builtin",
	},
	{
		name: "bot",
		description: "查看或切换助手",
		source: "builtin",
		argumentHint: "[use <bot>]",
	},
	{
		name: "swarm",
		description: "发起多 Bot 科研协作（研究工单账本）",
		source: "builtin",
		argumentHint: "<研究目标 | status | recover | handoff | budget +2m>",
	},
	{
		name: "mcp",
		description: "查看 MCP 服务",
		source: "builtin",
	},
	{
		name: "name",
		description: "重命名会话",
		source: "builtin",
		argumentHint: "<name>",
	},
];

/** Built-in slash command names reserved by the host/Pi runtime (never preempted by plugin commands). */
export const BUILTIN_RESERVED_SLASH_COMMANDS: ReadonlySet<string> = new Set([
	...COMMON_BUILTIN_COMMANDS.map((cmd) => cmd.name.toLowerCase()),
	"export",
	"settings",
	"help",
	"clear",
	"login",
	"logout",
	"model",
]);

function normalizeCommandName(raw: string): string {
	return raw.trim().replace(/^\/+/u, "");
}

function mapSource(source: SharedSlashCommandInfo["source"]): SlashCommandInfo["source"] {
	if (source === "template") return "prompt";
	return source;
}

function mergeSlashCommands(
	rawCommands: readonly SharedSlashCommandInfo[],
	pluginCommands: readonly SlashCommandInfo[] = [],
): SlashCommandInfo[] {
	const merged = new Map<string, SlashCommandInfo>();
	for (const cmd of COMMON_BUILTIN_COMMANDS) {
		merged.set(cmd.name.toLowerCase(), cmd);
	}
	for (const raw of rawCommands) {
		const name = normalizeCommandName(raw.name);
		if (!name) continue;
		const key = name.toLowerCase();
		const existing = merged.get(key);
		const description = raw.description?.trim() || existing?.description || "";
		const argumentHint = raw.argumentHint?.trim() || existing?.argumentHint;
		merged.set(key, {
			name,
			description,
			source: mapSource(raw.source),
			...(argumentHint ? { argumentHint } : {}),
		});
	}
	for (const cmd of pluginCommands) {
		const name = normalizeCommandName(cmd.name);
		if (!name) continue;
		const key = name.toLowerCase();
		if (merged.has(key)) continue;
		merged.set(key, { ...cmd, name });
	}
	return [...merged.values()];
}

export function finishLocalSlashCommand(
	ctx: NshHostContext,
	sessionId: string,
	text: string,
	messageId: string,
	delta?: string,
): void {
	if (ctx.messageIds?.get(sessionId) === messageId) {
		ctx.messageIds.delete(sessionId);
	}
	const token = text.trim().split(/\s+/u)[0] || "/";
	const cmdLabel = token.startsWith("/") ? token : `/${token}`;
	ctx.emitEvent({
		type: "stream_delta",
		sessionId,
		messageId,
		delta: delta ?? `已执行 ${cmdLabel}`,
		done: true,
	});
}

export function slashCommandHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		"sessions.listSlashCommands": async (
			rawSessionId?: unknown,
			rawCwd?: unknown,
		): Promise<SlashCommandInfo[]> => {
			const sessions = ctx.backend.sessions;
			if (!sessions) {
				throw new NshHostError("SERVICE_UNAVAILABLE", "Session service is not initialized");
			}
			const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
			const cwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : ctx.defaultCwd;
			const activeRuntime = sessionId
				? sessions.listActiveSessionRuntime().find((runtime) => runtime.sessionId === sessionId)
				: undefined;
			const rawCommands = activeRuntime
				? await sessions.listSlashCommands(sessionId)
				: await sessions.listSlashCommandsForCwd(cwd);
			const pluginCommands = ctx.agentDir ? collectEnabledPluginSlashCommands(ctx.agentDir, cwd) : [];
			return mergeSlashCommands(rawCommands ?? [], pluginCommands);
		},
	};
}
