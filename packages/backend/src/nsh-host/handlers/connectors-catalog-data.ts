import { MCP_PRESETS, type McpPreset } from "@drone/shared";
import { resolveAgentDesktopServerCommand } from "../../mcp/agent-desktop-runtime";
import type { ConnectorCatalogItem, ConnectorCatalogSourceInfo, ConnectorCategory } from "../types";
import { EXTRA_CURATED_RESEARCH_CONNECTORS } from "./connectors-catalog-extra";

export type RawConnectorCatalogItem = Omit<
	ConnectorCatalogItem,
	"installed" | "installedServerName" | "serverName" | "readOnly"
> & {
	/** Metadata-only whitelist of trusted providers eligible for explicit user account reuse (default 0 grants). */
	readonly optionalProviders?: readonly string[];
};

export const CONNECTOR_CATALOG_SOURCES: readonly ConnectorCatalogSourceInfo[] = [
	{
		id: "curated-research",
		label: "科研精选连接器",
		description: "零网络瞬开的 36 项生物医学、文献、实验室 ELN、桌面控制、浏览器与官方参考 MCP 预设",
		homepage: "https://github.com/Gyoungwe/Drone",
	},
	{
		id: "biocontext-registry",
		label: "BioContextAI Registry",
		description: "生物医学 MCP 同行评审注册表（biocontext.ai/registry.json，90 项）",
		homepage: "https://biocontext.ai",
	},
	{
		id: "github-mcp-registry",
		label: "GitHub MCP Registry",
		description: "GitHub 官方校验 MCP 注册表（api.mcp.github.com，1,140 项，含 Star 与 SPDX 许可）",
		homepage: "https://github.com/mcp",
	},
	{
		id: "official-mcp-registry",
		label: "Official MCP Registry",
		description: "Model Context Protocol 官方公开只读注册表（v0.1 latest）",
		homepage: "https://registry.modelcontextprotocol.io",
	},
];

const BASE_CURATED_RESEARCH_CONNECTORS: readonly RawConnectorCatalogItem[] = [
	{
		id: "biomcp",
		name: "BioMCP",
		description:
			"聚合 PubMed、PubTator3、ClinicalTrials.gov、ClinVar、cBioPortal、ChEMBL 与 OpenTargets 的生信检索 MCP",
		sourceId: "curated-research",
		category: "biomedical",
		transport: "stdio",
		command: "uvx",
		args: ["--from", "biomcp-python", "biomcp", "run"],
		optionalProviders: ["ncbi", "openfda"],
		defaultExposure: "deferred",
		authKind: "none",
		accessMode: "read-only",
		license: "MIT",
		homepage: "https://github.com/genomoncology/biomcp",
		runtimeNote: "需本机安装 uv/uvx（Python 运行时）；公开生物医学库零密钥即用",
	},
	{
		id: "biocontext-kb",
		name: "BioContextAI Knowledgebase MCP",
		description:
			"聚合 Europe PMC、UniProt、Ensembl、STRING、Reactome、OpenTargets、PDB 与 AlphaFold 的远端知识库",
		sourceId: "curated-research",
		category: "biomedical",
		transport: "streamable-http",
		url: "https://mcp.biocontext.ai/mcp",
		defaultExposure: "deferred",
		authKind: "none",
		accessMode: "read-only",
		license: "Apache-2.0",
		homepage: "https://github.com/biocontext-ai/knowledgebase-mcp",
		runtimeNote: "远端公开 Streamable HTTP 服务，零本地依赖、免密钥即用",
	},
	{
		id: "embl-ebi",
		name: "EMBL-EBI BioStudies & OLS4",
		description: "欧洲生物信息学研究所 BioStudies 试验数据与 OLS4 生物本体检索 MCP",
		sourceId: "curated-research",
		category: "biomedical",
		transport: "streamable-http",
		url: "https://www.ebi.ac.uk/ols4/api/mcp",
		defaultExposure: "deferred",
		authKind: "none",
		accessMode: "read-only",
		license: "Apache-2.0",
		homepage: "https://www.ebi.ac.uk/ols4",
		runtimeNote: "远端公开只读服务；可按需替换为机构或镜像 OLS4/BioStudies 端点",
	},
	{
		id: "zotero-mcp",
		name: "Zotero MCP",
		description: "Zotero 文献库全文与语义检索 MCP，支持本地库与 Zotero Web API",
		sourceId: "curated-research",
		category: "literature",
		transport: "stdio",
		command: "uvx",
		args: ["zotero-mcp"],
		envHints: ["ZOTERO_API_KEY", "ZOTERO_LIBRARY_ID"],
		optionalProviders: ["zotero"],
		defaultExposure: "deferred",
		authKind: "api-key",
		accessMode: "read-only",
		license: "MIT",
		homepage: "https://github.com/54yyyu/zotero-mcp",
		runtimeNote: "需本机 uvx；接入云端库需配置 ZOTERO_API_KEY 与 ZOTERO_LIBRARY_ID",
	},
	{
		id: "benchling",
		name: "Benchling Remote MCP",
		description: "Benchling 电子实验记录本（ELN）、序列与生物样本注册表远端 MCP",
		sourceId: "curated-research",
		category: "lab-eln",
		transport: "streamable-http",
		url: "https://mcp.benchling.com/mcp",
		urlEditable: true,
		urlPlaceholder: "https://your-lab.benchling.com/mcp",
		defaultExposure: "deferred",
		authKind: "oauth",
		accessMode: "read-write",
		license: "Commercial",
		homepage: "https://www.benchling.com",
		runtimeNote: "需组织 Benchling 账号 OAuth 2.1 授权；支持读写实验记录，请按需审阅权限",
	},
	{
		id: "biorender",
		name: "BioRender Remote MCP",
		description: "BioRender 科研插图模板、图标与图形资源远端 MCP",
		sourceId: "curated-research",
		category: "lab-eln",
		transport: "streamable-http",
		url: "https://mcp.biorender.com/mcp",
		defaultExposure: "deferred",
		authKind: "oauth",
		accessMode: "read-write",
		license: "Commercial",
		homepage: "https://www.biorender.com",
		runtimeNote: "需 BioRender 账号 OAuth 2.1 授权",
	},
	{
		id: "github-remote",
		name: "GitHub Remote MCP",
		description: "GitHub 官方远端 MCP，支持仓库代码、Issue、PR 与科研工作流检索及协作",
		sourceId: "curated-research",
		category: "workspace",
		transport: "streamable-http",
		url: "https://api.githubcopilot.com/mcp/",
		defaultExposure: "deferred",
		authKind: "oauth",
		accessMode: "read-write",
		license: "MIT",
		homepage: "https://github.com/github/github-mcp-server",
		runtimeNote: "通过 GitHub OAuth 2.1 一键授权，无需手工维护 PAT",
	},
	{
		id: "notion-remote",
		name: "Notion Remote MCP",
		description: "Notion 官方远端 MCP，检索与整理课题组知识库、会议纪要与实验文档",
		sourceId: "curated-research",
		category: "workspace",
		transport: "streamable-http",
		url: "https://mcp.notion.com/mcp",
		defaultExposure: "deferred",
		authKind: "oauth",
		accessMode: "read-write",
		license: "Commercial",
		homepage: "https://www.notion.so",
		runtimeNote: "通过 Notion OAuth 2.1 授权指定工作区页面",
	},
	{
		id: "google-drive-remote",
		name: "Google Drive Remote MCP",
		description: "Google Drive 科研文档、数据表与共享目录只读检索 MCP",
		sourceId: "curated-research",
		category: "workspace",
		transport: "streamable-http",
		url: "https://drivemcp.googleapis.com/mcp/v1",
		defaultExposure: "deferred",
		authKind: "oauth",
		accessMode: "read-only",
		license: "Commercial",
		homepage: "https://drive.google.com",
		runtimeNote: "需 Google OAuth 2.1 授权，默认只读范围",
	},
	{
		id: "tooluniverse",
		name: "Harvard ToolUniverse",
		description:
			"Harvard 千级科学工具宇宙（药物发现、基因组、蛋白组与临床分析），默认强制 codemode 零常驻膨胀",
		sourceId: "curated-research",
		category: "tool-universe",
		transport: "stdio",
		command: "uvx",
		args: ["tooluniverse-mcp"],
		optionalProviders: ["openalex", "ncbi", "semantic-scholar", "openfda"],
		defaultExposure: "codemode",
		authKind: "local-runtime",
		accessMode: "read-only",
		license: "Apache-2.0",
		homepage: "https://github.com/mims-harvard/ToolUniverse",
		runtimeNote: "体量较大且依赖本机 Python/uvx，默认强制 codemode 暴露以保护 Prompt Cache",
	},
];

const ALL_BASE_CURATED_CONNECTORS: readonly RawConnectorCatalogItem[] = [
	...BASE_CURATED_RESEARCH_CONNECTORS,
	...EXTRA_CURATED_RESEARCH_CONNECTORS,
];
const BASE_CURATED_IDS = new Set(ALL_BASE_CURATED_CONNECTORS.map((item) => item.id));
const READ_WRITE_PRESET_IDS = new Set([
	"jupyter",
	"r-mcptools",
	"playwright",
	"playwright-chrome",
	"agent-desktop",
	"mcp-filesystem",
	"mcp-memory",
	"mcp-git",
]);

function mapPresetCategory(preset: McpPreset): ConnectorCategory {
	if (preset.id === "pubmed") return "literature";
	if (preset.category === "bioinformatics") return "biomedical";
	return "workspace";
}

const PRESET_OPTIONAL_PROVIDERS: Readonly<Record<string, readonly string[]>> = {
	pubmed: ["ncbi"],
};

const MERGED_MCP_PRESET_CONNECTORS: readonly RawConnectorCatalogItem[] = MCP_PRESETS.filter(
	(preset) => !BASE_CURATED_IDS.has(preset.id),
).map((preset) => {
	const resolvedServer = preset.id === "agent-desktop" ? resolveAgentDesktopServerCommand() : preset.server;
	const optionalProviders = PRESET_OPTIONAL_PROVIDERS[preset.id];
	return {
		id: preset.id,
		name: preset.label.zh,
		description: preset.description.zh,
		sourceId: "curated-research",
		category: mapPresetCategory(preset),
		transport: "stdio",
		command: resolvedServer.command || "agent-desktop",
		args: [...resolvedServer.args],
		...(preset.envHints?.length ? { envHints: preset.envHints } : {}),
		...(optionalProviders?.length ? { optionalProviders } : {}),
		defaultExposure: preset.id === "tooluniverse" ? "codemode" : "deferred",
		authKind: preset.envHints?.length ? "api-key" : "local-runtime",
		accessMode: READ_WRITE_PRESET_IDS.has(preset.id) ? "read-write" : "read-only",
		...(preset.requiresWriteApproval ? { requiresWriteApproval: true } : {}),
		...(preset.tccGuidance ? { tccGuidance: preset.tccGuidance } : {}),
		license: preset.license ?? (preset.category === "browser" ? "Apache-2.0" : "MIT"),
		homepage: preset.homepage,
		runtimeNote: preset.setup?.zh ?? preset.permissionsHint?.zh ?? null,
	};
});

export const CURATED_RESEARCH_CONNECTORS: readonly RawConnectorCatalogItem[] = [
	...ALL_BASE_CURATED_CONNECTORS,
	...MERGED_MCP_PRESET_CONNECTORS,
];

const OFFLINE_FALLBACK_IDS = new Set(["biocontext-kb", "embl-ebi", "biomcp"]);

export const BIOCONTEXT_OFFLINE_FALLBACK: readonly RawConnectorCatalogItem[] =
	CURATED_RESEARCH_CONNECTORS.filter((item) => OFFLINE_FALLBACK_IDS.has(item.id)).map((item) => ({
		...item,
		sourceId: "biocontext-registry" as const,
		runtimeNote: `离线代表项 · ${item.transport === "streamable-http" ? "公开只读 Streamable HTTP" : "需本机 uvx"}`,
	}));
