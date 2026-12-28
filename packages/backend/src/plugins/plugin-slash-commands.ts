import type { SlashCommandInfo } from "@gyoungwe/drone-contracts/nsh-protocol";
import { PluginCommandIndex } from "./command-index";
import { computePluginAvailability, PluginRegistryStore } from "./registry";
import { getHostPluginSecurityContext } from "./session-skill-env";

/** Built-in slash command names reserved by the host/Pi runtime (never preempted by plugin commands). */
export const BUILTIN_RESERVED_SLASH_COMMANDS: ReadonlySet<string> = new Set([
	"compact",
	"reload",
	"bot",
	"swarm",
	"mcp",
	"name",
	"export",
	"settings",
	"help",
	"clear",
	"login",
	"logout",
	"model",
]);

function buildEnabledCommandIndex(agentDir: string, cwd?: string): PluginCommandIndex | null {
	let doc: ReturnType<PluginRegistryStore["read"]>;
	try {
		doc = new PluginRegistryStore(agentDir).read();
	} catch {
		return null;
	}
	if (doc.plugins.length === 0) return null;
	const sources = doc.plugins
		.filter((rec) => computePluginAvailability(rec, { cwd }).enabledInProject)
		.map((rec) => ({
			pluginKey: rec.pluginKey,
			installId: rec.installId,
			enabled: true,
			commands: rec.manifest.commands,
		}));
	return sources.length > 0 ? new PluginCommandIndex(sources) : null;
}

/**
 * Collects `/commands` from installed plugins enabled in `cwd` so chat slash-command
 * completion (`sessions.listSlashCommands`) exposes all installed science pack commands.
 */
export function collectEnabledPluginSlashCommands(agentDir: string, cwd?: string): SlashCommandInfo[] {
	const index = buildEnabledCommandIndex(agentDir, cwd);
	if (!index) return [];
	const out: SlashCommandInfo[] = [];
	const seen = new Set<string>();
	for (const entry of index.listAll({ onlyEnabled: true })) {
		const name = entry.command.replace(/^\/+/u, "").trim();
		if (!name) continue;
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		const [taskZh, taskEn] = entry.dto.task;
		const descPair = entry.dto.description;
		const descZh = descPair?.[0]?.trim() || taskZh.trim();
		const descEn = descPair?.[1]?.trim() || taskEn.trim();
		const description = descZh && descEn && descZh !== descEn ? `${descZh} · ${descEn}` : descZh || descEn;
		const argumentHint = entry.dto.requiresProvider ? `[query] (${entry.dto.requiresProvider})` : "[query]";
		out.push({ name, description, source: "prompt", argumentHint });
	}
	return out;
}

/**
 * Expands a user-entered plugin slash command (`/<cmd> <args>`) into its structured
 * task prompt template + user arguments without preempting built-in or registered commands.
 */
export function expandPluginSlashCommand(
	agentDir: string,
	cwd: string,
	rawText: string,
	reservedNames?: ReadonlySet<string>,
): string | null {
	const trimmed = rawText.trim();
	const match = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
	if (!match?.[1]) return null;
	const cmdName = match[1].toLowerCase();
	if (BUILTIN_RESERVED_SLASH_COMMANDS.has(cmdName) || reservedNames?.has(cmdName)) return null;

	const index = buildEnabledCommandIndex(agentDir, cwd);
	if (!index) return null;
	const resolved = index.resolve(`/${cmdName}`, { onlyEnabled: true });
	const entry = resolved.matches[0];
	if (!entry) return null;

	const args = match[2]?.trim() ?? "";
	const [taskZh, taskEn] = entry.dto.task;
	const descZh = entry.dto.description?.[0]?.trim();
	const lines: string[] = [
		`执行科研插件命令 /${cmdName}（${taskZh}${taskEn && taskEn !== taskZh ? ` / ${taskEn}` : ""}）`,
	];
	if (descZh) lines.push(`任务说明：${descZh}`);
	if (entry.dto.skillIds?.length) {
		lines.push(`优先使用关联技能：${entry.dto.skillIds.join(", ")}`);
	}
	if (entry.dto.requiresProvider) {
		const grantService = getHostPluginSecurityContext(agentDir)?.grantService;
		const activeGrant = grantService?.findActiveGrant({
			consumerKind: "plugin",
			consumerId: entry.pluginKey,
			provider: entry.dto.requiresProvider,
			projectCwd: cwd,
		});
		if (!activeGrant) {
			lines.push(
				`账号提示：该命令依赖「${entry.dto.requiresProvider}」授权，当前项目尚未连接有效账号；如确需调用受控服务，请先引导用户在插件详情页完成账号连接。`,
			);
		}
	}
	if (args) lines.push(`用户输入：${args}`);
	return lines.join("\n");
}
