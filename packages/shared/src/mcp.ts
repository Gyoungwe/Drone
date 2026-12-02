export type McpServerRuntimeStatus =
	| "connected"
	| "cached"
	| "failed"
	| "needs-auth"
	| "not-connected"
	| "disabled"
	| "blocked";

export interface McpServerStatus {
	name: string;
	status: McpServerRuntimeStatus;
	toolCount: number;
	directToolCount?: number;
	resourceCount?: number;
	failedAgoSeconds?: number;
	disabled: boolean;
	listenState?: string;
	catalogStale?: boolean;
	/** Why the runtime refused a project-scoped server (e.g. project servers need approval). */
	blockedReason?: string;
}

/**
 * MCP runtime state as seen by the host:
 * - `missing`: no MCP runtime (pi-mcp-adapter) is bundled/loaded, so mcp.json is never read.
 * - `starting`: the runtime is bundled but has not reported status for this project yet.
 * - `running`: the runtime reported at least one status snapshot.
 */
export type McpRuntimeState = "missing" | "starting" | "running";

export interface McpStatus {
	version: 1;
	servers: McpServerStatus[];
	totalTools: number;
	totalResources: number;
	connectedCount: number;
	disabledCount: number;
	runtime?: McpRuntimeState;
}

export interface McpConfigServer {
	name: string;
	transport: "stdio" | "http" | "socket" | "unknown";
	command?: string;
	url?: string;
	disabled: boolean;
	scope: "user" | "project";
	sourcePath: string;
}

export interface McpConfigSnapshot {
	path: string;
	cwd: string | null;
	servers: McpConfigServer[];
	/** Metadata-only diagnostics for external/project MCP entries. */
	diagnostics?: import("./mcp-external").McpDiagnostic[];
}

export interface McpStatusEvent {
	cwd: string;
	status: McpStatus;
}

/** Bundled MCP runtime: the desktop installer ships this exact pi package (see packages/desktop/pi-packages). */
export const MCP_RUNTIME_PACKAGE = "pi-mcp-adapter";
/** pi-mcp-adapter 5.1.0 is compatible with Drone's Pi 1.7.0 runtime baseline (peer ^1.0.0). */
export const MCP_RUNTIME_VERSION = "5.1.0";

const SERVER_STATUSES: ReadonlySet<string> = new Set<McpServerRuntimeStatus>([
	"connected",
	"cached",
	"failed",
	"needs-auth",
	"not-connected",
	"disabled",
	"blocked",
]);

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * Reduce a runtime status snapshot (pi-mcp-adapter `pi-mcp-adapter/status/v1`) to the host contract.
 * Unknown fields are dropped and unknown server states become `not-connected`, so a newer
 * runtime can never break the strict IPC schema. Returns null for payloads that are not snapshots.
 */
export function normalizeMcpStatus(payload: unknown, runtime: McpRuntimeState = "running"): McpStatus | null {
	if (!payload || typeof payload !== "object") return null;
	const raw = payload as Record<string, unknown>;
	if (raw.version !== 1 || !Array.isArray(raw.servers)) return null;
	const servers: McpServerStatus[] = [];
	for (const item of raw.servers) {
		if (!item || typeof item !== "object") continue;
		const server = item as Record<string, unknown>;
		if (typeof server.name !== "string" || !server.name) continue;
		const status =
			typeof server.status === "string" && SERVER_STATUSES.has(server.status)
				? server.status
				: "not-connected";
		servers.push({
			name: server.name,
			status: status as McpServerRuntimeStatus,
			toolCount: count(server.toolCount),
			...(server.directToolCount !== undefined ? { directToolCount: count(server.directToolCount) } : {}),
			...(server.resourceCount !== undefined ? { resourceCount: count(server.resourceCount) } : {}),
			...(typeof server.failedAgoSeconds === "number" && server.failedAgoSeconds >= 0
				? { failedAgoSeconds: server.failedAgoSeconds }
				: {}),
			disabled: server.disabled === true,
			...(typeof server.listenState === "string" ? { listenState: server.listenState } : {}),
			...(server.catalogStale === true ? { catalogStale: true } : {}),
			...(typeof server.blockedReason === "string" ? { blockedReason: server.blockedReason } : {}),
		});
	}
	return {
		version: 1,
		servers,
		totalTools: count(raw.totalTools),
		totalResources: count(raw.totalResources),
		connectedCount: count(raw.connectedCount),
		disabledCount: count(raw.disabledCount),
		runtime,
	};
}

/**
 * 一键接入的现成 MCP（不自研）：写入用户级 ~/.pi/agent/mcp.json，可随时在 MCP 面板停用。
 * computer use 先接浏览器控制（Playwright MCP，微软官方维护）。
 */
export type McpPresetId =
	| "playwright"
	| "playwright-chrome"
	| "mcp-fetch"
	| "mcp-filesystem"
	| "mcp-memory"
	| "mcp-git"
	| "mcp-sequential-thinking"
	| "mcp-time";

export interface McpPreset {
	id: McpPresetId;
	name: string;
	category: "browser" | "reference";
	packageName: string;
	transport: "stdio";
	label: { zh: string; en: string };
	description: { zh: string; en: string };
	permissionsHint?: { zh: string; en: string };
	/** Extra steps the user must do outside Drone (e.g. install a browser extension). */
	setup?: { zh: string; en: string; url: string };
	homepage: string;
	server: { command: string; args: string[] };
}
export const MCP_PRESETS: readonly McpPreset[] = [
	{
		id: "playwright",
		name: "playwright",
		category: "browser",
		packageName: "@playwright/mcp",
		transport: "stdio",
		label: { zh: "浏览器控制（Playwright MCP）", en: "Browser control (Playwright MCP)" },
		description: {
			zh: "让 Agent 用你电脑上的 Chrome 打开一个独立窗口，打开网页、点击、填表、截图和读取页面结构；登录状态会保存在该浏览器配置里，下次无需重登。遇到 Cloudflare 等人机验证时，Agent 会停下来请你在窗口里手动完成，不会尝试绕过。首次使用会通过 npx 下载，需要 Node.js。它看不到你已经打开的 Chrome 标签页。",
			en: "Lets the agent drive a separate window of your installed Chrome: open pages, click, fill forms, take screenshots and read page structure. Sign-ins are kept in that browser profile so you do not log in again. On Cloudflare or other human checks the agent stops and asks you to complete them in the window; it never tries to bypass them. First use downloads it via npx and needs Node.js. It cannot see the Chrome tabs you already have open.",
		},
		permissionsHint: { zh: "网络访问 · 独立浏览器窗口", en: "Network · Isolated Chrome profile" },
		homepage: "https://github.com/microsoft/playwright-mcp",
		server: { command: "npx", args: ["-y", "@playwright/mcp@latest", "--browser", "chrome"] },
	},
	{
		id: "playwright-chrome",
		name: "playwright-chrome",
		category: "browser",
		packageName: "@playwright/mcp",
		transport: "stdio",
		label: { zh: "控制我已打开的 Chrome", en: "Control my open Chrome" },
		description: {
			zh: "用 Playwright MCP 的扩展模式连接你正在用的 Chrome / Edge，复用已打开的标签页和登录状态；首次连接时在浏览器里选择要交给 Agent 的标签页。需要 Node.js。",
			en: "Connects Playwright MCP in extension mode to the Chrome or Edge you are using, reusing open tabs and signed-in sessions. On first connection you pick the tab to hand over. Needs Node.js.",
		},
		permissionsHint: { zh: "复用意向标签页 · 需扩展授权", en: "Selected browser tabs · Extension" },
		setup: {
			zh: "先在 Chrome 应用商店安装「Playwright MCP Bridge」扩展（必须从商店安装，手动加载的扩展 ID 不同会连不上）；想免去每次确认，可把扩展页显示的 PLAYWRIGHT_MCP_EXTENSION_TOKEN 填进该服务的 env。",
			en: 'First install the "Playwright MCP Bridge" extension from the Chrome Web Store (unpacked builds have a different ID and will not connect). To skip the per-connection prompt, add the PLAYWRIGHT_MCP_EXTENSION_TOKEN shown by the extension to the server env.',
			url: "https://chromewebstore.google.com/detail/playwright-mcp-bridge/mmlmfjhmonkocbjadbfplnigmagldckm",
		},
		homepage: "https://github.com/microsoft/playwright-mcp/tree/main/packages/extension",
		server: { command: "npx", args: ["-y", "@playwright/mcp@latest", "--extension"] },
	},
	{
		id: "mcp-fetch",
		name: "fetch",
		category: "reference",
		packageName: "mcp-server-fetch",
		transport: "stdio",
		label: { zh: "Fetch（官方网页抓取）", en: "Fetch (Official Reference)" },
		description: {
			zh: "官方 MCP 参考服务器：抓取公开网页并转换为适合大模型阅读的 Markdown 文本（遵循 robots.txt）。需要 uvx。",
			en: "Official MCP reference server for fetching public web content and converting it to Markdown (respects robots.txt). Requires uvx.",
		},
		permissionsHint: { zh: "外网只读 · 遵循 robots.txt", en: "Public web read-only" },
		homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
		server: { command: "uvx", args: ["mcp-server-fetch"] },
	},
	{
		id: "mcp-filesystem",
		name: "filesystem",
		category: "reference",
		packageName: "@modelcontextprotocol/server-filesystem",
		transport: "stdio",
		label: { zh: "Filesystem（官方受控目录读写）", en: "Filesystem (Official Reference)" },
		description: {
			zh: "官方 MCP 参考服务器：在显式授权的目录边界内安全读取、搜索与编辑本地文件。安装后可在 mcp.json 中指定允许访问的路径。",
			en: "Official MCP reference server for scoped local file operations with configurable allowed directory roots in mcp.json.",
		},
		permissionsHint: { zh: "本地文件读写 · 可限目录", en: "Local FS · Scoped roots" },
		homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
		server: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
	},
	{
		id: "mcp-memory",
		name: "memory",
		category: "reference",
		packageName: "@modelcontextprotocol/server-memory",
		transport: "stdio",
		label: { zh: "Memory（官方知识图谱记忆）", en: "Memory (Official Reference)" },
		description: {
			zh: "官方 MCP 参考服务器：基于本地知识图谱持久保存实体、关系与观察记录，适合跨会话追踪科研概念与实验实体。",
			en: "Official MCP reference server providing a local knowledge graph of entities, relations, and observations across sessions.",
		},
		permissionsHint: { zh: "本地持久化 · 无外网请求", en: "Local graph · Offline" },
		homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/memory",
		server: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
	},
	{
		id: "mcp-git",
		name: "git",
		category: "reference",
		packageName: "mcp-server-git",
		transport: "stdio",
		label: { zh: "Git（官方仓库检查）", en: "Git (Official Reference)" },
		description: {
			zh: "官方 MCP 参考服务器：以结构化方式查询 Git 仓库的提交历史、差异与文件状态。需要 uvx。",
			en: "Official MCP reference server for structured Git repository inspection, diffs, and commit history. Requires uvx.",
		},
		permissionsHint: { zh: "本地仓库读写 · 无外网请求", en: "Local Git repo" },
		homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/git",
		server: { command: "uvx", args: ["mcp-server-git"] },
	},
	{
		id: "mcp-sequential-thinking",
		name: "sequential-thinking",
		category: "reference",
		packageName: "@modelcontextprotocol/server-sequential-thinking",
		transport: "stdio",
		label: { zh: "Sequential Thinking（官方分步推演）", en: "Sequential Thinking (Official Reference)" },
		description: {
			zh: "官方 MCP 参考服务器：为复杂实验设计与假设检验提供可回溯、可分支的结构化思考链工具。",
			en: "Official MCP reference server for dynamic, reflective step-by-step problem solving with revision and branching.",
		},
		permissionsHint: { zh: "纯计算推演 · 无文件/网络副作用", en: "Stateless · No side effects" },
		homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking",
		server: { command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] },
	},
	{
		id: "mcp-time",
		name: "time",
		category: "reference",
		packageName: "mcp-server-time",
		transport: "stdio",
		label: { zh: "Time（官方时区与时间换算）", en: "Time (Official Reference)" },
		description: {
			zh: "官方 MCP 参考服务器：基于 IANA 时区表获取准确时间与跨时区换算，适合投稿截止与多中心协作排期。需要 uvx。",
			en: "Official MCP reference server for IANA timezone lookup and conversion. Requires uvx.",
		},
		permissionsHint: { zh: "纯只读 · 无外部副作用", en: "Read-only · Local" },
		homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/time",
		server: { command: "uvx", args: ["mcp-server-time"] },
	},
];
