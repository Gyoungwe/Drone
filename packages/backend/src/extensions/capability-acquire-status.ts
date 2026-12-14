import { hostText } from "../reply-language";

export type CapabilityInstallStatus = "written" | "pending_reload" | "registered" | "failed";

export function sanitizeAcquireError(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replaceAll(/(token|secret|api[_-]?key|password|authorization)\s*[:=]\s*\S+/giu, "$1=[redacted]")
		.slice(0, 240);
}

function countRegisteredServerTools(tools: readonly string[], serverName: string): number {
	const ns = serverName
		.trim()
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/gu, "_")
		.replaceAll(/^_+|_+$/gu, "");
	if (!ns) return 0;
	const prefix = `mcp__${ns}__`;
	return tools.filter((name) => name.toLowerCase().startsWith(prefix)).length;
}

function buildReloadMessage(status: CapabilityInstallStatus, count: number, failureReason?: string): string {
	if (failureReason)
		return hostText(
			`已写入配置，但热加载失败：${failureReason}`,
			`Configuration saved, but hot reload failed: ${failureReason}`,
		);
	if (status === "pending_reload")
		return hostText(
			"已写入配置，将在本轮结束/下一轮自动热加载生效，无需重启。",
			"Configuration saved; hot reload will take effect automatically at the end of this turn or before the next turn—no restart needed.",
		);
	if (status === "registered")
		return hostText(
			`已写入配置并注册 ${count} 个工具。`,
			`Configuration saved and registered ${count} tool(s).`,
		);
	return hostText("已写入配置，等待工具注册。", "Configuration saved; waiting for tool registration.");
}

export function buildCapabilityInstallDetails(opts: {
	readonly action: "install_skill" | "install_mcp";
	readonly result: Record<string, unknown>;
	readonly reloadDeferred: boolean;
	readonly failureReason?: string;
	readonly registeredTools?: readonly string[];
}): Record<string, unknown> {
	const { action, result, reloadDeferred, failureReason, registeredTools } = opts;
	const installed = action === "install_mcp" || (!result.blocked && !result.previewOnly);
	if (!installed) return result;
	const serverName =
		action === "install_mcp" && typeof result.serverName === "string" ? result.serverName : undefined;
	const registeredToolCount =
		serverName && registeredTools ? countRegisteredServerTools(registeredTools, serverName) : 0;
	const status: CapabilityInstallStatus = failureReason
		? "failed"
		: reloadDeferred
			? "pending_reload"
			: registeredToolCount > 0
				? "registered"
				: "written";
	return {
		...result,
		status,
		...(action === "install_mcp" ? { registeredToolCount } : {}),
		...(failureReason ? { failureReason } : {}),
		reloadStatus: reloadDeferred ? ("deferred" as const) : ("reloaded" as const),
		reloadMessage: buildReloadMessage(status, registeredToolCount, failureReason),
	};
}
