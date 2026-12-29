import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, join } from "node:path";
import type {
	BioContextBrowseParams,
	BioContextCatalogItem,
	BioContextDirectionId,
	BioContextDirectionMeta,
	BioContextRuntimeAvailability,
} from "../types";

export interface BioContextDirectionDefinition {
	readonly id: BioContextDirectionId;
	readonly labelZh: string;
	readonly labelEn: string;
	readonly patterns: readonly RegExp[];
}

export interface BioContextClassifyInput {
	readonly identifier?: string;
	readonly name?: string;
	readonly description?: string;
	readonly keywords?: readonly string[];
}

export type CachedBioContextItem = Omit<BioContextCatalogItem, "installed" | "installedServerName">;

const re = (words: string): readonly RegExp[] => words.split("|").map((w) => new RegExp(w, "i"));

const DIR_SPECS: readonly [BioContextDirectionId, string, string, string][] = [
	[
		"genomics",
		"基因组与变异",
		"Genomics & Variants",
		"genom|variant|clinvar|gnomad|gwas|ensembl|vep|crispr|flybase|drosophila|\\brna\\b|\\bdna\\b|sequenc|ncbi|\\bsra\\b|\\bgeo\\b|mygene|myvariant|biothings|gget|biomart|rnacentral|phylogen|plant-genom",
	],
	[
		"single-cell",
		"单细胞与空间",
		"Single-Cell & Spatial",
		"single-cell|scrna|spatial|anndata|scverse|scvi|scanpy|scvelo|cellxgene|census|seurat|h5ad|cell-type",
	],
	[
		"literature-clinical",
		"文献与临床",
		"Literature & Clinical",
		"pubmed|biorxiv|medrxiv|europe\\s*pmc|literature|clinical-trial|openfda|\\bfda\\b|pharmacovigilance|epidemiolog|public-health|\\bwho\\b|\\bcdc\\b|omop|medical-cod|icd-10|snomed|rxnorm|clinical|oncolog|vigilance",
	],
	[
		"protein-drug",
		"蛋白与药物",
		"Protein & Drug",
		"protein|pdbe|alphafold|uniprot|interpro|pymol|chembl|pubchem|drug|pharmacolog|pharmacogenom|peptide|ligand|antibod|structural|docking|disphase|opentargets|tooluniverse",
	],
	[
		"pathway-kg",
		"通路与知识图谱",
		"Pathways & Knowledge Graphs",
		"pathway|reactome|kegg|stringdb|\\bstring\\b|ontolog|ols4|knowledge-graph|knowledge-base|biocypher|sparql|enrichr|geneset|go-term|interactome|aging|longevity|biocontext_kb|biobtree|ebisearch",
	],
	[
		"imaging-workflow",
		"成像与工作流",
		"Imaging & Workflows",
		"napari|image-analysis|microscop|computer-vision|plantcv|hyperspectral|phenotyp|protocol|nextflow|snakemake|workflow|meta-mcp|data-aggregator|zenodo|cellosaurus",
	],
];

export const BIOCONTEXT_DIRECTIONS: readonly BioContextDirectionDefinition[] = DIR_SPECS.map(
	([id, labelZh, labelEn, words]) => ({ id, labelZh, labelEn, patterns: re(words) }),
);

export function classifyBioContextDirection(input: BioContextClassifyInput): BioContextDirectionId {
	const primary = [input.identifier ?? "", input.name ?? "", ...(input.keywords ?? [])].join(" ");
	const desc = input.description ?? "";
	let bestId: BioContextDirectionId = "pathway-kg";
	let bestScore = 0;
	for (const dir of BIOCONTEXT_DIRECTIONS) {
		let score = 0;
		for (const pattern of dir.patterns) {
			if (pattern.test(primary)) score += 3;
			if (pattern.test(desc)) score += 1;
		}
		if (score > bestScore) {
			bestScore = score;
			bestId = dir.id;
		}
	}
	return bestId;
}

// Format: id|serverName|name|description|direction|endpoint|spaceArgs|license|homepage|toolCount
const OFFLINE_SPECS: readonly string[] = [
	"gwas-catalog/mcp|gwas-catalog-mcp|GWAS Catalog MCP|Query genome-wide association study variants, traits, and genomic loci.|genomics|https://www.ebi.ac.uk/gwas/mcp||Apache-2.0|https://www.ebi.ac.uk/gwas|12",
	"FlyBase/flybase-mcp|flybase-mcp|FlyBase MCP|Drosophila genomics, genes, alleles, and sequence annotations via FlyBase.|genomics|https://mcp.flybase.org/mcp||MIT|https://github.com/FlyBase/flybase-mcp|37",
	"YosefLab/scvi-tools-mcp|scvi-tools-mcp|scvi-tools MCP|Probabilistic single-cell and spatial omics analysis with scvi-tools.|single-cell|uvx|scvi-tools-mcp|BSD-3-Clause|https://github.com/YosefLab/scvi-tools-mcp|14",
	"biocontext-ai/anndata-mcp|anndata-mcp|AnnData MCP|Inspect and query single-cell AnnData h5ad matrices and scverse datasets.|single-cell|uvx|anndata-mcp|MIT|https://github.com/biocontext-ai/anndata-mcp|10",
	"genomoncology/biomcp|biomcp|BioMCP|Biomedical literature, PubMed, ClinicalTrials.gov, and clinical oncology search.|literature-clinical|uvx|--from biomcp-python biomcp run|MIT|https://github.com/genomoncology/biomcp|18",
	"cyanheads/pubmed-mcp-server|pubmed-mcp-server|PubMed MCP Server|Search PubMed biomedical literature abstracts, citations, and clinical articles.|literature-clinical|npx|-y @cyanheads/pubmed-mcp-server|Apache-2.0|https://github.com/cyanheads/pubmed-mcp-server|8",
	"InterPro/mcp-server|interpro-mcp|InterPro MCP|Protein families, structural domains, and functional sites from EMBL-EBI InterPro.|protein-drug|https://www.ebi.ac.uk/interpro/mcp||Apache-2.0|https://github.com/InterPro/mcp-server|15",
	"opentargets/platform-mcp|opentargets-mcp|Open Targets MCP|Drug target identification, protein pharmacology, and target-disease associations.|protein-drug|https://mcp.platform.opentargets.org/mcp||Apache-2.0|https://platform.opentargets.org|14",
	"biocontext-ai/knowledgebase-mcp|biocontext-kb|BioContextAI Knowledgebase MCP|Unified biomedical knowledge-base across STRING, Reactome pathways, UniProt, and Ensembl.|pathway-kg|https://mcp.biocontext.ai/mcp||Apache-2.0|https://github.com/biocontext-ai/knowledgebase-mcp|17",
	"EBISPOT/ols4|ols4-mcp|EMBL-EBI OLS4 MCP|Biomedical ontology lookup service for GO terms, UBERON, MONDO, and HPO.|pathway-kg|https://www.ebi.ac.uk/ols4/api/mcp||Apache-2.0|https://www.ebi.ac.uk/ols4|9",
	"royerlab/napari-mcp|napari-mcp|Napari MCP|Interactive microscopy image-analysis and scientific visualization via napari.|imaging-workflow|uvx|napari-mcp|BSD-3-Clause|https://github.com/royerlab/napari-mcp|11",
	"zenodo/zenodo-mcp|zenodo-mcp|Zenodo Research Workflow MCP|Search Zenodo datasets, scientific protocols, and reproducible workflow records.|imaging-workflow|uvx|zenodo-mcp|MIT|https://zenodo.org|6",
];

export const BIOCONTEXT_OFFLINE_TOP_12: readonly CachedBioContextItem[] = OFFLINE_SPECS.map((row) => {
	const [
		id = "",
		serverName = "",
		name = "",
		description = "",
		direction = "pathway-kg",
		endpoint = "",
		rawArgs = "",
		license = "MIT",
		homepage = "https://biocontext.ai",
		rawCount = "0",
	] = row.split("|");
	const isHttps = endpoint.startsWith("https://");
	return {
		id,
		serverName,
		name,
		description,
		direction: direction as BioContextDirectionId,
		installability: "installable",
		installMode: isHttps ? "cloud-https" : "local-stdio",
		transport: isHttps ? "streamable-http" : "stdio",
		...(isHttps ? { url: endpoint } : { command: endpoint, args: rawArgs ? rawArgs.split(" ") : [] }),
		defaultExposure: "deferred",
		authKind: isHttps ? "none" : "local-runtime",
		license,
		homepage,
		codeRepository: homepage,
		toolCount: Number(rawCount),
	};
});

const runtimeCache: { value: BioContextRuntimeAvailability | null } = { value: null };
export const resetBioContextRuntimeProbeCache = (): void => {
	runtimeCache.value = null;
};

function hasCmd(cmd: string): boolean {
	const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
	return (process.env.PATH ?? "").split(delimiter).some(
		(dir) =>
			Boolean(dir) &&
			exts.some((ext) => {
				try {
					accessSync(join(dir, `${cmd}${ext}`), fsConstants.X_OK);
					return true;
				} catch {
					return false;
				}
			}),
	);
}

export function probeLocalRuntimes(): BioContextRuntimeAvailability {
	runtimeCache.value ??= { uvx: hasCmd("uvx"), uv: hasCmd("uv"), npx: hasCmd("npx") };
	return runtimeCache.value;
}

export function filterBioContextCatalog(
	hydrated: readonly BioContextCatalogItem[],
	params?: BioContextBrowseParams,
): {
	readonly items: readonly BioContextCatalogItem[];
	readonly directions: readonly BioContextDirectionMeta[];
	readonly installableCount: number;
	readonly cloudCount: number;
} {
	const visible = params?.includeMetadataOnly
		? hydrated
		: hydrated.filter((i) => i.installability !== "metadata-only");
	const counts = new Map<string, number>();
	for (const i of visible) counts.set(i.direction, (counts.get(i.direction) ?? 0) + 1);
	const q = (params?.query ?? "").trim().toLowerCase().slice(0, 120);
	const items = visible.filter(
		(i) =>
			(!params?.cloudOnly || i.installMode === "cloud-https") &&
			(!params?.direction || params.direction === "all" || i.direction === params.direction) &&
			(!q ||
				[i.id, i.name, i.description, i.license, ...(i.keywords ?? [])].join(" ").toLowerCase().includes(q)),
	);
	return {
		items,
		directions: BIOCONTEXT_DIRECTIONS.map(({ id, labelZh, labelEn }) => ({
			id,
			labelZh,
			labelEn,
			count: counts.get(id) ?? 0,
		})),
		installableCount: visible.filter((i) => i.installability === "installable").length,
		cloudCount: visible.filter((i) => i.installMode === "cloud-https").length,
	};
}
