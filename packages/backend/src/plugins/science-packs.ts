import type {
	PluginCommandDto,
	PluginLocalizedText,
	PluginPromptDto,
	PluginProviderRequirementDto,
	PluginViewerKind,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { buildSciencePackPromptItems, SCIENCE_PACK_PROMPTS } from "./science-prompts";
import { GOOGLE_DRIVE_OFFICIAL_MCP_URL, listScienceProviders } from "./science-providers";

export const SCIENCE_SKILLS_REPO = "google-deepmind/science-skills";
export const SCIENCE_SKILLS_DEFAULT_REF = "main";
export const SCIENCE_SKILLS_BASELINE_COMMIT = "370f8f33";
export const SCIENCE_SKILLS_COMMIT = SCIENCE_SKILLS_BASELINE_COMMIT;
export const SCIENCE_CATALOG_REVISION = `drone-science-packs@2026-12-29+${SCIENCE_SKILLS_COMMIT}`;

/** 3 skills in google-deepmind/science-skills excluded from the 6 primary packs. */
export const ISOLATED_SCIENCE_SKILLS = {
	credentials: {
		reason: "isolated_host_account_wizard",
		note: "由 Drone 宿主统一账号向导替代，禁用写 ~/.env 的指令及交叉引用。",
	},
	predictingthepast: { reason: "standalone_skill_catalog", note: "保留在单技能目录，避免无关首装。" },
	workflow_skill_creator: { reason: "standalone_skill_catalog", note: "保留在单技能目录，避免无关首装。" },
} as const;

/** Legacy skills superseded by upgraded Antigravity 1.1.0 parity skills. */
export const RETIRED_SCIENCE_SKILLS = {
	alphagenome_single_variant_analysis: {
		supersededBy: "alphagenome_model",
		reason: "superseded_by_alphagenome_v2_sdk",
		note: "已被 AlphaGenome v2 SDK 技能 alphagenome_model 取代，升级后可归档清理。",
	},
} as const;

export interface SciencePackMcpDef {
	readonly id: string;
	readonly transport: "stdio" | "streamable-http";
	readonly exposure: "deferred" | "codemode";
	readonly provider?: string;
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly sharedOwnerPluginKey?: string;
}

export interface SciencePackViewDef {
	readonly id: PluginViewerKind;
	readonly name: string;
	readonly ownerPluginKey: string;
}

export interface SciencePackDefinition {
	readonly packId: string;
	readonly pluginKey: string;
	readonly sourceKey: string;
	readonly iconIndex: number;
	readonly name: PluginLocalizedText;
	readonly category: PluginLocalizedText;
	readonly description: PluginLocalizedText;
	readonly sourcesSummary: string;
	readonly sourceDisplay: string;
	readonly requiresAccount?: boolean;
	readonly version: string;
	readonly license: string;
	readonly prompts: readonly PluginLocalizedText[];
	readonly promptItems: readonly PluginPromptDto[];
	readonly commands: readonly PluginCommandDto[];
	readonly skills: readonly string[];
	readonly providerIds: readonly string[];
	readonly providers: readonly PluginProviderRequirementDto[];
	readonly mcpServers: readonly SciencePackMcpDef[];
	readonly views: readonly SciencePackViewDef[];
}

const CITATIONS_VIEW: SciencePackViewDef = {
	id: "citations",
	name: "Citations Viewer",
	ownerPluginKey: "builtin:literature",
};
const DATASET_VIEW: SciencePackViewDef = {
	id: "dataset",
	name: "Curated Dataset Viewer",
	ownerPluginKey: "builtin:compute",
};
const CITATIONS_MCP: SciencePackMcpDef = {
	id: "citations_viewer",
	transport: "stdio",
	exposure: "deferred",
	sharedOwnerPluginKey: "builtin:literature",
};
const DATASET_MCP: SciencePackMcpDef = {
	id: "curated_dataset_viewer",
	transport: "stdio",
	exposure: "deferred",
	sharedOwnerPluginKey: "builtin:compute",
};

function makePack(
	raw: Omit<
		SciencePackDefinition,
		"pluginKey" | "sourceKey" | "prompts" | "promptItems" | "providers" | "sourceDisplay"
	> & { readonly sourceDisplay?: string },
): SciencePackDefinition {
	return {
		...raw,
		pluginKey: `builtin:${raw.packId}`,
		sourceKey: `drone-builtin://${raw.packId}`,
		sourceDisplay: raw.sourceDisplay ?? `science-skills @ ${SCIENCE_SKILLS_COMMIT}`,
		prompts: SCIENCE_PACK_PROMPTS[raw.packId] ?? [],
		promptItems: buildSciencePackPromptItems(raw.packId),
		providers: listScienceProviders(raw.providerIds),
	};
}

export const SCIENCE_PACKS: readonly SciencePackDefinition[] = [
	makePack({
		packId: "literature",
		iconIndex: 0,
		name: ["文献检索与引文核验", "Scientific Literature"],
		category: ["文献与引用", "Literature"],
		description: [
			"检索论文、追踪预印本与正式版关系，逐条核对稿件中的引文依据。",
			"Find papers, trace preprint-to-publication versions, and audit manuscript citations.",
		],
		sourcesSummary: "PubMed · Europe PMC · OpenAlex · arXiv · bioRxiv · Citation Checker",
		version: "1.1.0",
		license: "Apache-2.0 (code) / CC-BY-4.0 (docs)",
		commands: [
			{
				name: "/papers",
				task: ["检索论文", "Papers"],
				skillIds: [
					"pubmed_database",
					"literature_search_europepmc",
					"literature_search_openalex",
					"literature_search_arxiv",
					"literature_search_biorxiv",
					"paper_finder",
				],
			},
			{
				name: "/citation-audit",
				task: ["核对引文", "Citation audit"],
				skillIds: ["citation_checker", "citation_check_viewer", "pubmed_database"],
			},
			{
				name: "/doi-check",
				task: ["核对 DOI", "DOI check"],
				skillIds: ["literature_search_openalex", "paper_finder"],
			},
		],
		skills: [
			"pubmed_database",
			"literature_search_europepmc",
			"literature_search_openalex",
			"literature_search_arxiv",
			"literature_search_biorxiv",
			"citation_checker",
			"citation_check_viewer",
			"paper_finder",
			"paper_processing",
		],
		providerIds: ["ncbi", "openalex"],
		mcpServers: [CITATIONS_MCP],
		views: [CITATIONS_VIEW],
	}),
	makePack({
		packId: "genomics",
		iconIndex: 1,
		name: ["基因与变异", "Genomics & AlphaGenome"],
		category: ["基因与变异", "Genomics"],
		description: [
			"对照变异注释、调控元件与组织表达，严格区分模型预测和观察证据。",
			"Compare variant annotations, regulatory elements, and observed tissue expression.",
		],
		sourcesSummary: "ClinVar · Ensembl · GTEx · gnomAD · AlphaGenome",
		version: "1.1.0",
		license: "Apache-2.0 (code) / CC-BY-4.0 (docs)",
		commands: [
			{
				name: "/variant-evidence",
				task: ["汇总变异证据", "Variant evidence"],
				skillIds: ["clinvar_database", "dbsnp_database", "ensembl_database", "gnomad_database"],
			},
			{
				name: "/atlas",
				task: ["查看图谱", "Atlas"],
				skillIds: [
					"alphagenome_model",
					"alphagenome_atlas_website_links",
					"alphagenome_variant_impact_score",
				],
				requiresProvider: "alphagenome",
			},
			{
				name: "/compare-releases",
				task: ["比较数据库版本", "Compare releases"],
				skillIds: ["gtex_database", "ensembl_database"],
			},
		],
		skills: [
			"alphagenome_model",
			"alphagenome_atlas_website_links",
			"alphagenome_variant_impact_score",
			"clinvar_database",
			"dbsnp_database",
			"ensembl_database",
			"gnomad_database",
			"gtex_database",
			"encode_ccres_database",
			"jaspar_database",
			"ucsc_conservation_and_tfbs",
			"unibind_database",
			"human_protein_atlas_database",
		],
		providerIds: ["ncbi", "alphagenome"],
		mcpServers: [DATASET_MCP],
		views: [DATASET_VIEW],
	}),
	makePack({
		packId: "structure",
		iconIndex: 2,
		name: ["结构与化学", "Structural Biology & Chemistry"],
		category: ["结构与化学", "Chemistry"],
		description: [
			"检索蛋白结构与置信度指标，核对化合物标识、盐型与实验来源。",
			"Inspect protein structures, confidence metrics, compound identifiers, and sources.",
		],
		sourcesSummary: "UniProt · AlphaFold · PDB · ChEMBL · PubChem",
		version: "1.0.0",
		license: "Apache-2.0 (code) / CC-BY-4.0 (docs)",
		commands: [
			{
				name: "/structure-record",
				task: ["查阅结构记录", "Structure record"],
				skillIds: ["uniprot_database", "pdb_database", "alphafold_database_fetch_and_analyze"],
			},
			{
				name: "/compound-table",
				task: ["整理化合物表", "Compound table"],
				skillIds: ["chembl_database", "pubchem_database"],
			},
		],
		skills: [
			"alphafold_database_fetch_and_analyze",
			"pdb_database",
			"uniprot_database",
			"interpro_database",
			"foldseek_structural_search",
			"pymol",
			"chembl_database",
			"pubchem_database",
			"string_database",
		],
		providerIds: [],
		mcpServers: [DATASET_MCP],
		views: [DATASET_VIEW],
	}),
	makePack({
		packId: "clinical",
		iconIndex: 3,
		name: ["临床研究与药物证据", "Clinical & Drug Discovery"],
		category: ["临床与药物", "Clinical"],
		description: [
			"比对临床试验终点、药物标签与公开安全报告，标明证据类型与来源。",
			"Compare clinical trial endpoints, drug labels, safety reports, and pathways.",
		],
		sourcesSummary: "ClinicalTrials.gov · openFDA · Open Targets · Reactome",
		version: "1.1.0",
		license: "Apache-2.0 (code) / CC-BY-4.0 (docs)",
		commands: [
			{ name: "/trial-compare", task: ["比较试验", "Trial compare"], skillIds: ["clinical_trials_database"] },
			{ name: "/safety-evidence", task: ["核验安全证据", "Safety evidence"], skillIds: ["openfda_database"] },
			{
				name: "/pathway-sources",
				task: ["追踪通路来源", "Pathway sources"],
				skillIds: ["opentargets_database", "reactome_database"],
			},
		],
		skills: ["clinical_trials_database", "openfda_database", "opentargets_database", "reactome_database"],
		providerIds: ["openfda"],
		mcpServers: [CITATIONS_MCP, DATASET_MCP],
		views: [CITATIONS_VIEW, DATASET_VIEW],
	}),
	makePack({
		packId: "workspace",
		iconIndex: 4,
		name: ["课题资料连接", "Research Workspace Connectors"],
		category: ["资料连接", "Connectors"],
		description: [
			"串联个人文献库、代码版本与团队笔记，保留出处和日期，不静默外写。",
			"Connect personal reference libraries, code releases, and notes with provenance.",
		],
		sourcesSummary: "Zotero · GitHub · Google Drive · Notion",
		sourceDisplay: "MIT · Zotero / GitHub / Drive / Notion",
		requiresAccount: true,
		version: "1.0.0",
		license: "MIT / Remote OAuth",
		commands: [
			{ name: "/library", task: ["检索文献库", "Library"], requiresProvider: "zotero" },
			{ name: "/project-sources", task: ["汇总项目来源", "Project sources"] },
			{ name: "/notes-diff", task: ["比对笔记", "Notes diff"] },
		],
		skills: [],
		providerIds: ["zotero", "github-remote", "notion-remote", "drive"],
		mcpServers: [
			{
				id: "zotero-mcp",
				transport: "stdio",
				exposure: "deferred",
				provider: "zotero",
				command: "uvx",
				args: ["zotero-mcp"],
			},
			{
				id: "github-remote",
				transport: "streamable-http",
				exposure: "deferred",
				provider: "github-remote",
				url: "https://api.githubcopilot.com/mcp/",
			},
			{
				id: "notion-remote",
				transport: "streamable-http",
				exposure: "deferred",
				provider: "notion-remote",
				url: "https://mcp.notion.com/mcp",
			},
			{
				id: "google-drive-remote",
				transport: "streamable-http",
				exposure: "deferred",
				provider: "drive",
				url: GOOGLE_DRIVE_OFFICIAL_MCP_URL,
			},
		],
		views: [CITATIONS_VIEW],
	}),
	makePack({
		packId: "compute",
		iconIndex: 5,
		name: ["数据整理与计算", "Bioinformatics & Compute"],
		category: ["计算与整理", "Compute"],
		description: [
			"整理 CSV 数据字典、审阅缺失值与单位冲突，汇总环境清单与集群作业回执。",
			"Curate CSV dictionaries, audit missing values and unit conflicts, and review run receipts.",
		],
		sourcesSummary: "CSV · Dataset Curator · Ontologies · Python · R · HPC",
		version: "1.1.0",
		license: "Apache-2.0 (code) / CC-BY-4.0 (docs)",
		commands: [
			{
				name: "/dataset-curate",
				task: ["整理数据集", "Dataset curate"],
				skillIds: [
					"dataset_curator",
					"curated_dataset_viewer",
					"paper_processing",
					"map_ncbi_taxonomy",
					"map_uberon",
					"embl_ebi_ols",
					"quickgo_database",
				],
			},
			{ name: "/runtime-check", task: ["检查环境", "Runtime check"], skillIds: ["uv"] },
			{ name: "/run-receipt", task: ["读取作业回执", "Run receipt"] },
		],
		skills: [
			"ncbi_sequence_fetch",
			"protein_sequence_msa",
			"protein_sequence_similarity_search",
			"embl_ebi_ols",
			"quickgo_database",
			"dataset_curator",
			"curated_dataset_viewer",
			"paper_processing",
			"map_ncbi_taxonomy",
			"map_uberon",
			"uv",
		],
		providerIds: ["ncbi-compute", "ebi-contact"],
		mcpServers: [DATASET_MCP],
		views: [DATASET_VIEW],
	}),
];

export function getSciencePack(packIdOrPluginKey: string): SciencePackDefinition | undefined {
	const clean = packIdOrPluginKey.replace(/^builtin:/u, "").trim();
	return SCIENCE_PACKS.find((pack) => pack.packId === clean || pack.pluginKey === packIdOrPluginKey);
}
