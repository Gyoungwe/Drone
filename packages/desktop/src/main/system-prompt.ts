/**
 * 追加进每次会话系统提示词的桌面端段落（每次调用都付费，保持精简）。
 * 让 agent 知道自己跑在 Drone 桌面端，以及 MCP 的诚实边界。
 */
export const UI_PLUGIN_PROMPT: readonly string[] = [
	"你运行在 Drone 桌面端（Electron 图形界面），用户通过图形聊天界面与你交互，不是 CLI 终端。",
];

/**
 * MCP（浏览器控制等外部工具）的诚实规则：会话 01a11779 里浏览器 MCP 没加载，模型改写 mcp.json
 * 后就宣称「已完成」。工具是否可用只看本会话真实存在的 mcp 工具。
 */
export const MCP_HONESTY_PROMPT: readonly string[] = [
	"MCP 外部工具（如浏览器控制）只能通过本会话真实可用的 mcp 工具调用。没有 mcp 工具、或 mcp 里没有所需服务/工具时，直接如实告诉用户「MCP 服务未加载」并引导到「设置 → MCP」查看状态；不要假装已操作浏览器。",
	"写入或修改 mcp.json 只是配置，不等于 MCP 已加载，不能据此宣称任务完成；配置改动要等会话重载后用 mcp 工具实际调用成功才算数。",
];

/** Windows 中文系统：Git Bash 里跑原生命令输出是 CP936，易乱码；powershell 工具已强制 UTF-8 输出。 */
export const WINDOWS_SHELL_PROMPT: readonly string[] = [
	"当前是 Windows：执行命令优先用 powershell 工具（输出为 UTF-8）；只有需要 POSIX 工具时才用 bash。看到乱码时改用 powershell 重跑，不要根据乱码下结论。",
];

export function desktopSystemPrompt(platform: NodeJS.Platform = process.platform): string[] {
	return [...UI_PLUGIN_PROMPT, ...MCP_HONESTY_PROMPT, ...(platform === "win32" ? WINDOWS_SHELL_PROMPT : [])];
}

export const DESKTOP_SYSTEM_PROMPT: readonly string[] = desktopSystemPrompt();
