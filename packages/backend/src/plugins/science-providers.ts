import type { PluginProviderRequirementDto } from "@gyoungwe/drone-contracts/nsh-protocol";

export interface ScienceProviderSpec extends PluginProviderRequirementDto {
	readonly id: string;
	readonly officialEndpoint?: string;
	readonly forbiddenDomains?: readonly string[];
}

export const GOOGLE_DRIVE_OFFICIAL_MCP_URL = "https://drivemcp.googleapis.com/mcp/v1";

export const SCIENCE_PROVIDERS: Readonly<Record<string, ScienceProviderSpec>> = {
	ncbi: {
		id: "ncbi",
		provider: "ncbi",
		displayName: ["NCBI E-utilities", "NCBI E-utilities"],
		domains: ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov", "pmc.ncbi.nlm.nih.gov"],
		method: "api_key",
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
		required: false,
		keyGuideUrl: "https://www.ncbi.nlm.nih.gov/account/settings/",
		privacyNote: "仅向 NCBI 官方端点注入，提升 E-utilities 速率额度；公开预印本入口不共享此密钥。",
	},
	"ncbi-compute": {
		id: "ncbi-compute",
		provider: "ncbi",
		displayName: ["NCBI 序列检索", "NCBI Sequence Fetch"],
		domains: ["eutils.ncbi.nlm.nih.gov"],
		method: "api_key",
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
		required: false,
		keyGuideUrl: "https://www.ncbi.nlm.nih.gov/account/settings/",
		privacyNote: "仅向 eutils.ncbi.nlm.nih.gov 注入，不向默认 Python/R/uv 或远端集群作业继承。",
	},
	openalex: {
		id: "openalex",
		provider: "openalex",
		displayName: ["OpenAlex API", "OpenAlex API"],
		domains: ["api.openalex.org", "content.openalex.org"],
		method: "api_key",
		delivery: "env",
		envKeys: ["OPENALEX_API_KEY"],
		required: false,
		keyGuideUrl: "https://openalex.org/settings/api",
		privacyNote: "仅向 OpenAlex 官方域名注入，提升每日检索与全文元数据配额。",
	},
	"semantic-scholar": {
		id: "semantic-scholar",
		provider: "semantic-scholar",
		displayName: ["Semantic Scholar", "Semantic Scholar"],
		domains: ["api.semanticscholar.org"],
		method: "api_key",
		delivery: "env",
		envKeys: ["SEMANTIC_SCHOLAR_API_KEY"],
		required: false,
		keyGuideUrl: "https://www.semanticscholar.org/product/api",
		privacyNote: "可选索引适配器，仅在显式启用后向 api.semanticscholar.org 传递。",
	},
	alphagenome: {
		id: "alphagenome",
		provider: "alphagenome",
		displayName: ["AlphaGenome API", "AlphaGenome API"],
		domains: ["gdmscience.googleapis.com"],
		forbiddenDomains: ["storage.googleapis.com"],
		method: "api_key",
		delivery: "env",
		envKeys: ["ALPHAGENOME_API_KEY"],
		required: true,
		keyGuideUrl: "https://alphagenome.google/api",
		privacyNote:
			"仅限非商业科研用途（非临床诊断，条款见 https://alphagenome.google/terms）；仅向 gdmscience.googleapis.com 注入，禁止向 storage.googleapis.com 公共文件下载转交此密钥。",
	},
	openfda: {
		id: "openfda",
		provider: "openfda",
		displayName: ["openFDA API", "openFDA API"],
		domains: ["api.fda.gov"],
		method: "api_key",
		delivery: "env",
		envKeys: ["FDA_API_KEY"],
		required: false,
		keyGuideUrl: "https://open.fda.gov/apis/authentication/",
		privacyNote: "可选密钥，仅向 api.fda.gov 注入，不向 ClinicalTrials.gov 或其他库传递。",
	},
	zotero: {
		id: "zotero",
		provider: "zotero",
		displayName: ["Zotero 文献库", "Zotero Library"],
		domains: ["api.zotero.org"],
		method: "api_key",
		delivery: "env",
		envKeys: ["ZOTERO_API_KEY", "ZOTERO_LIBRARY_ID", "ZOTERO_LIBRARY_TYPE"],
		required: false,
		keyGuideUrl: "https://www.zotero.org/settings/keys",
		privacyNote: "仅访问云端 Zotero Web API 时需要；本地模式不发送云端密钥。",
	},
	"github-remote": {
		id: "github-remote",
		provider: "github-remote",
		displayName: ["GitHub Remote MCP", "GitHub Remote MCP"],
		domains: ["api.githubcopilot.com"],
		officialEndpoint: "https://api.githubcopilot.com/mcp/",
		method: "oauth",
		delivery: "bearer",
		envKeys: [],
		required: false,
		keyGuideUrl: "https://github.com/github/github-mcp-server",
		privacyNote: "使用独立 OAuth 2.1 授权，禁止把 GitHub REST PAT 当作远端 MCP 通用令牌。",
	},
	"notion-remote": {
		id: "notion-remote",
		provider: "notion-remote",
		displayName: ["Notion Remote MCP", "Notion Remote MCP"],
		domains: ["mcp.notion.com"],
		officialEndpoint: "https://mcp.notion.com/mcp",
		method: "oauth",
		delivery: "bearer",
		envKeys: [],
		required: false,
		tokenFallback: "integration_token",
		keyGuideUrl: "https://www.notion.so",
		privacyNote: "使用独立 OAuth 2.1 授权指定工作区页面，默认只读检索。",
	},
	drive: {
		id: "drive",
		provider: "drive",
		displayName: ["Google Drive Remote MCP", "Google Drive Remote MCP"],
		domains: ["drivemcp.googleapis.com"],
		officialEndpoint: GOOGLE_DRIVE_OFFICIAL_MCP_URL,
		method: "oauth",
		delivery: "bearer",
		envKeys: [],
		required: false,
		keyGuideUrl: "https://developers.google.com/workspace/drive/api/reference/mcp",
		privacyNote: "使用官方端点 https://drivemcp.googleapis.com/mcp/v1 与独立 OAuth 2.1 只读授权。",
	},
	"ebi-contact": {
		id: "ebi-contact",
		provider: "ebi-contact",
		displayName: ["EMBL-EBI 联系邮箱", "EMBL-EBI Contact Email"],
		domains: ["www.ebi.ac.uk"],
		method: "email",
		delivery: "email_param",
		envKeys: ["USER_EMAIL"],
		required: false,
		keyGuideUrl: "https://www.ebi.ac.uk/Tools/webservices/",
		privacyNote: "仅在调用 EBI 异步序列服务且经用户明确同意时向 www.ebi.ac.uk 提交联系邮箱。",
	},
	"polite-email": {
		id: "polite-email",
		provider: "polite-email",
		displayName: ["科研礼貌池联系邮箱", "Polite Pool Contact Email"],
		domains: ["api.unpaywall.org", "api.crossref.org", "eutils.ncbi.nlm.nih.gov"],
		method: "email",
		delivery: "email_param",
		envKeys: ["USER_EMAIL"],
		required: false,
		keyGuideUrl: "https://api.crossref.org/swagger-ui/index.html",
		privacyNote: "非密钥联系邮箱，仅向 Unpaywall、CrossRef 与 NCBI 礼貌池请求附带，用于提升公共 API 稳定性。",
	},
	crossref: {
		id: "crossref",
		provider: "crossref",
		displayName: ["Crossref API", "Crossref API"],
		domains: ["api.crossref.org"],
		method: "api_key",
		delivery: "env",
		envKeys: ["CROSSREF_API_KEY"],
		required: false,
		keyGuideUrl: "https://www.crossref.org/services/metadata-delivery/plus-service/",
		privacyNote: "可选密钥，仅向 api.crossref.org 注入，用于引文核验的高配额 Crossref Metadata Plus 检索。",
	},
};

export function getScienceProvider(id: string): ScienceProviderSpec | undefined {
	return SCIENCE_PROVIDERS[id];
}

export function listScienceProviders(ids: readonly string[]): readonly PluginProviderRequirementDto[] {
	const result: PluginProviderRequirementDto[] = [];
	for (const id of ids) {
		const spec = SCIENCE_PROVIDERS[id];
		if (!spec) continue;
		const { id: _id, officialEndpoint: _ep, forbiddenDomains: _forb, ...dto } = spec;
		result.push(dto);
	}
	return result;
}
