/**
 * 一键接入的现成 MCP（不自研）：写入用户级 ~/.pi/agent/mcp.json，可随时在 MCP 面板停用。
 * 生信 6 个精选预设置顶（默认常开 0 个，一键启用），其后为浏览器控制与官方参考服务。
 */
export type McpPresetExposure = "deferred" | "codemode" | "direct" | "hidden";

export type McpPresetId =
	| "biomcp"
	| "tooluniverse"
	| "pubmed"
	| "jupyter"
	| "r-mcptools"
	| "galaxy"
	| "playwright"
	| "playwright-chrome"
	| "agent-desktop"
	| "mcp-fetch"
	| "mcp-filesystem"
	| "mcp-memory"
	| "mcp-git"
	| "mcp-sequential-thinking"
	| "mcp-time";

export interface McpTccGuidance {
	readonly macosPermissions: readonly string[];
	readonly guideCommand: string;
	readonly statusCommand: string;
}

export interface McpPreset {
	id: McpPresetId;
	name: string;
	category: "bioinformatics" | "browser" | "desktop" | "reference";
	packageName: string;
	license?: string;
	transport: "stdio";
	label: { zh: string; en: string };
	description: { zh: string; en: string };
	permissionsHint?: { zh: string; en: string };
	/** Requires fail-closed human approval (session-only) for non-read-only MCP actions. */
	requiresWriteApproval?: boolean;
	/** Platform TCC/OS permission guidance (e.g. macOS Accessibility & Screen Recording). */
	tccGuidance?: McpTccGuidance;
	envHints?: readonly string[];
	/** Extra steps the user must do outside Drone (e.g. install a browser extension). */
	setup?: { zh: string; en: string; url: string };
	homepage: string;
	server: { command: string; args: string[]; exposure?: McpPresetExposure };
}

export const MCP_PRESETS: readonly McpPreset[] = [
	{
		id: "biomcp",
		name: "biomcp",
		category: "bioinformatics",
		packageName: "biomcp-cli",
		license: "MIT",
		transport: "stdio",
		label: { zh: "BioMCP（生物医学变异与临床检索）", en: "BioMCP (Biomedical Variants & Trials)" },
		description: {
			zh: "集成基因、变异、临床试验与生物医学文献检索（通过预编译 PyPI biomcp-cli 免编译启动，需要 uvx）。可选环境变量：S2_API_KEY、ONCOKB_TOKEN、ALPHAGENOME_API_KEY、ORCID_ACCESS_TOKEN、BIOMCP_STUDY_DIR。",
			en: "Biomedical research MCP covering genes, variants, clinical trials, and literature via prebuilt PyPI biomcp-cli (requires uvx). Optional env: S2_API_KEY, ONCOKB_TOKEN, ALPHAGENOME_API_KEY, ORCID_ACCESS_TOKEN, BIOMCP_STUDY_DIR.",
		},
		permissionsHint: { zh: "外网只读 · 生物医学公开库", en: "Public bio APIs · Read-only" },
		envHints: ["S2_API_KEY", "ONCOKB_TOKEN", "ALPHAGENOME_API_KEY", "ORCID_ACCESS_TOKEN", "BIOMCP_STUDY_DIR"],
		homepage: "https://github.com/genomoncology/biomcp",
		server: {
			command: "uvx",
			args: ["--from", "biomcp-cli==0.9.3", "biomcp", "serve"],
			exposure: "deferred",
		},
	},
	{
		id: "tooluniverse",
		name: "tooluniverse",
		category: "bioinformatics",
		packageName: "tooluniverse",
		license: "Apache-2.0",
		transport: "stdio",
		label: { zh: "ToolUniverse（2,700+ 科学工具统一入口）", en: "ToolUniverse (2,700+ Scientific Tools)" },
		description: {
			zh: "哈佛 MIMS 维护的科学工具生态，以 compact-mode 暴露 4 个紧凑元工具按需调用 2,700+ 生物医学/化学/组学接口，节省上下文（需要 uvx）。可选环境变量：NCBI_API_KEY。",
			en: "Harvard MIMS scientific tool ecosystem exposing 4 compact meta-tools over 2,700+ biomedical, chemistry, and omics APIs (requires uvx). Optional env: NCBI_API_KEY.",
		},
		permissionsHint: { zh: "外网科研接口 · 紧凑元工具模式", en: "Scientific APIs · Compact codemode" },
		envHints: ["NCBI_API_KEY"],
		homepage: "https://github.com/mims-harvard/ToolUniverse",
		server: {
			command: "uvx",
			args: ["--from", "tooluniverse==1.5.13", "tooluniverse-smcp-stdio", "--compact-mode"],
			exposure: "codemode",
		},
	},
	{
		id: "pubmed",
		name: "pubmed",
		category: "bioinformatics",
		packageName: "@cyanheads/pubmed-mcp-server",
		license: "Apache-2.0",
		transport: "stdio",
		label: { zh: "PubMed MCP（NCBI 文献检索与引用）", en: "PubMed MCP (NCBI Literature Search)" },
		description: {
			zh: "通过 NCBI E-utilities 检索 PubMed / PMC 生物医学文献、摘要与 MeSH 词表（需要 Node.js / npx）。可选环境变量：NCBI_API_KEY（提速至 10 req/s）、NCBI_ADMIN_EMAIL、UNPAYWALL_EMAIL、MCP_LOG_LEVEL。",
			en: "Search PubMed/PMC biomedical literature, abstracts, and MeSH terms via NCBI E-utilities (requires Node.js / npx). Optional env: NCBI_API_KEY (10 req/s), NCBI_ADMIN_EMAIL, UNPAYWALL_EMAIL, MCP_LOG_LEVEL.",
		},
		permissionsHint: { zh: "外网只读 · NCBI E-utilities", en: "NCBI E-utilities · Read-only" },
		envHints: ["NCBI_API_KEY", "NCBI_ADMIN_EMAIL", "UNPAYWALL_EMAIL", "MCP_LOG_LEVEL"],
		homepage: "https://github.com/cyanheads/pubmed-mcp-server",
		server: {
			command: "npx",
			args: ["-y", "@cyanheads/pubmed-mcp-server@2.12.5"],
			exposure: "deferred",
		},
	},
	{
		id: "jupyter",
		name: "jupyter",
		category: "bioinformatics",
		packageName: "jupyter-mcp-server",
		license: "BSD-3-Clause",
		transport: "stdio",
		label: { zh: "Jupyter MCP（交互式 Notebook 分析）", en: "Jupyter MCP (Interactive Notebooks)" },
		description: {
			zh: "连接本机或远程 JupyterLab 内核，读写并执行生信分析 Notebook 单元格与图像输出（需要 uvx 与已启动的 JupyterLab）。可选环境变量：JUPYTER_URL（默认 http://localhost:8888）、JUPYTER_TOKEN、ALLOW_IMG_OUTPUT。",
			en: "Connect to a running JupyterLab server to inspect, edit, and execute notebook cells and visual outputs (requires uvx and JupyterLab). Optional env: JUPYTER_URL (default http://localhost:8888), JUPYTER_TOKEN, ALLOW_IMG_OUTPUT.",
		},
		permissionsHint: {
			zh: "执行 Notebook 代码 · 需本机 JupyterLab",
			en: "Kernel execution · Local JupyterLab",
		},
		envHints: ["JUPYTER_URL", "JUPYTER_TOKEN", "ALLOW_IMG_OUTPUT"],
		homepage: "https://github.com/datalayer/jupyter-mcp-server",
		server: {
			command: "uvx",
			args: ["jupyter-mcp-server==2.2.6"],
			exposure: "deferred",
		},
	},
	{
		id: "r-mcptools",
		name: "r-mcptools",
		category: "bioinformatics",
		packageName: "mcptools",
		license: "MIT",
		transport: "stdio",
		label: { zh: "R mcptools（Posit 官方 R 会话工具）", en: "R mcptools (Posit R Session Tools)" },
		description: {
			zh: "由 Posit 维护的原生 R MCP 服务器，面向 DESeq2、Seurat、Bioconductor 与 ggplot2 等生信 R 生态（需要 R 与 CRAN mcptools 包，无需环境变量）。",
			en: "Posit-maintained native R MCP server for DESeq2, Seurat, Bioconductor, and ggplot2 workflows (requires R and the CRAN mcptools package; no env vars required).",
		},
		permissionsHint: { zh: "本地 R 会话 · Bioconductor / tidyverse", en: "Local R session · Bioconductor" },
		setup: {
			zh: "若本机尚未安装 mcptools，请先在终端运行：Rscript -e 'install.packages(\"mcptools\")'",
			en: "If mcptools is not installed yet, run: Rscript -e 'install.packages(\"mcptools\")'",
			url: "https://github.com/posit-dev/mcptools",
		},
		homepage: "https://github.com/posit-dev/mcptools",
		server: {
			command: "Rscript",
			args: ["-e", "mcptools::mcp_server()"],
			exposure: "deferred",
		},
	},
	{
		id: "galaxy",
		name: "galaxy",
		category: "bioinformatics",
		packageName: "galaxy-mcp",
		license: "MIT",
		transport: "stdio",
		label: { zh: "Galaxy MCP（公共生信工作流平台）", en: "Galaxy MCP (Bioinformatics Workflows)" },
		description: {
			zh: "连接 UseGalaxy 等 Galaxy 实例，检索工具、管理历史数据集并提交可复现生信分析流程（需要 uvx）。可选环境变量：GALAXY_URL（如 https://usegalaxy.org）、GALAXY_API_KEY。",
			en: "Connect to Galaxy servers (e.g. UseGalaxy) to browse tools, manage histories, and run reproducible bioinformatics workflows (requires uvx). Optional env: GALAXY_URL, GALAXY_API_KEY.",
		},
		permissionsHint: { zh: "远程 Galaxy 实例 · 需 API Key", en: "Remote Galaxy server · API key" },
		envHints: ["GALAXY_URL", "GALAXY_API_KEY"],
		homepage: "https://github.com/galaxyproject/galaxy-mcp",
		server: {
			command: "uvx",
			args: ["galaxy-mcp==1.12.0"],
			exposure: "deferred",
		},
	},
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
		id: "agent-desktop",
		name: "agent-desktop",
		category: "desktop",
		packageName: "agent-desktop",
		license: "Apache-2.0",
		transport: "stdio",
		label: {
			zh: "桌面控制 Computer Use（agent-desktop）",
			en: "Desktop Control Computer Use (agent-desktop)",
		},
		description: {
			zh: "基于 vercel-labs/agent-desktop（Apache-2.0）的跨平台桌面自动化 MCP：读取系统无障碍树、截屏并受控执行点击、键盘输入与热键（优先使用全局 agent-desktop，否则回退 npx -y agent-desktop mcp）。所有写/交互操作默认强制逐会话审批。",
			en: "Cross-platform desktop automation MCP powered by vercel-labs/agent-desktop (Apache-2.0): inspect accessibility trees, capture screenshots, and perform gated clicks/typing/hotkeys (prefers global agent-desktop binary, falls back to npx -y agent-desktop mcp). All write/interactive actions require session-only approval.",
		},
		permissionsHint: {
			zh: "桌面读写 · macOS 需授「辅助功能」与「屏幕录制」 · 写操作强制审批",
			en: "Desktop read-write · macOS Accessibility & Screen Recording · Write approval",
		},
		requiresWriteApproval: true,
		tccGuidance: {
			macosPermissions: ["Accessibility (辅助功能)", "Screen Recording (屏幕录制)"],
			guideCommand: "agent-desktop permissions --guide",
			statusCommand: "agent-desktop status",
		},
		setup: {
			zh: "macOS 需在「系统设置 → 隐私与安全性」中授予「辅助功能 (Accessibility)」与「屏幕录制 (Screen Recording)」权限；可在终端运行 `agent-desktop permissions --guide` 查看引导，或运行 `agent-desktop status` 检查连通与授权状态。",
			en: "On macOS, grant Accessibility and Screen Recording in System Settings → Privacy & Security. Run `agent-desktop permissions --guide` for setup steps or `agent-desktop status` to verify connectivity and permissions.",
			url: "https://github.com/vercel-labs/agent-desktop",
		},
		homepage: "https://github.com/vercel-labs/agent-desktop",
		server: { command: "npx", args: ["-y", "agent-desktop", "mcp"], exposure: "deferred" },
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
