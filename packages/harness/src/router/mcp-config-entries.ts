import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { type CapabilityEntry, canonicalMcpServerName } from "./entries.ts";
import { fingerprintOf } from "./fingerprint.ts";

export type McpExposure = "deferred" | "codemode" | "direct";

interface RawMcpServerConfig {
	enabled?: boolean;
	disabled?: boolean;
	exposure?: unknown;
	toolExposure?: unknown;
	description?: string;
	url?: string;
	command?: string;
	args?: unknown;
}

const KNOWN_MCP_DESCRIPTIONS: Readonly<Record<string, string>> = {
	biomcp:
		"BioMCP biomedical literature PubMed PubTator3 ClinicalTrials ClinVar cBioPortal ChEMBL OpenTargets database",
	"biocontext-kb":
		"BioContextAI biomedical knowledgebase Europe PMC UniProt Ensembl STRING Reactome OpenTargets PDB AlphaFold",
	"embl-ebi": "EMBL-EBI BioStudies OLS4 biological ontology biomedical database",
	"open-targets": "Open Targets Platform drug target disease genetics evidence biomedical database",
	synapse: "Synapse Sage Bionetworks multi-omics cohort AMP-AD HTAN genomics database",
	"gwas-catalog-mcp": "GWAS Catalog genome-wide association studies variants traits genetics database",
	"gwas-catalog": "GWAS Catalog genome-wide association studies variants traits genetics database",
	"pdbe-mcp": "EMBL-EBI PDBe protein structure ligands binding sites 3D-Beacons structural biology",
	pdbe: "EMBL-EBI PDBe protein structure ligands binding sites 3D-Beacons structural biology",
	"string-mcp": "STRING protein-protein interaction network functional enrichment pathway biology",
	string: "STRING protein-protein interaction network functional enrichment pathway biology",
	"rdkit-mcp": "RDKit cheminformatics molecules SMILES descriptors drug discovery chemistry",
	rdkit: "RDKit cheminformatics molecules SMILES descriptors drug discovery chemistry",
	tooluniverse: "Harvard ToolUniverse scientific tools drug discovery genomics proteomics clinical analysis",
	pubmed: "PubMed NCBI biomedical literature citations abstracts search",
	"arxiv-mcp": "arXiv preprint literature papers LaTeX BibTeX search",
	arxiv: "arXiv preprint literature papers LaTeX BibTeX search",
	"biorxiv-mcp": "bioRxiv medRxiv biology medicine preprint literature search",
	biorxiv: "bioRxiv medRxiv biology medicine preprint literature search",
	"zotero-mcp": "Zotero reference library literature citations PDF search",
	zotero: "Zotero reference library literature citations PDF search",
	consensus: "Consensus peer-reviewed academic literature evidence synthesis",
	context7: "Context7 official library API documentation Scanpy Seurat Nextflow Bioconductor PyTorch",
	deepwiki: "DeepWiki open-source GitHub repository architecture source code documentation",
	"huggingface-mcp": "Hugging Face models datasets papers Spaces machine learning",
	huggingface: "Hugging Face models datasets papers Spaces machine learning",
	benchling: "Benchling ELN electronic lab notebook sequences bio-registry",
	biorender: "BioRender scientific figure illustration templates icons",
	linear: "Linear project issue tracking research engineering tasks",
	"github-remote": "GitHub repository code issues pull requests workflow",
	github: "GitHub repository code issues pull requests workflow",
	"notion-remote": "Notion workspace knowledge base meeting notes lab documents",
	notion: "Notion workspace knowledge base meeting notes lab documents",
	"google-drive-remote": "Google Drive shared research documents spreadsheets",
	"google-drive": "Google Drive shared research documents spreadsheets",
	jupyter: "Jupyter notebook Python data analysis visualization execution",
	"r-mcptools": "R statistics bioinformatics mcptools ggplot2 analysis",
	playwright: "Playwright browser web automation page inspection",
	"playwright-chrome": "Playwright Chrome browser web automation page inspection",
};

function readExposureString(value: unknown): string {
	if (typeof value === "string") return value.trim().toLowerCase();
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const obj = value as Record<string, unknown>;
		for (const key of ["default", "mode", "exposure", "*"]) {
			if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim().toLowerCase();
		}
		const values = Object.values(obj).filter((v): v is string => typeof v === "string");
		if (values.length > 0 && values.every((v) => v.trim().toLowerCase() === "hidden")) return "hidden";
	}
	return "";
}

function normalizeExposure(raw: RawMcpServerConfig, name: string): McpExposure | "hidden" {
	const value = readExposureString(raw.exposure) || readExposureString(raw.toolExposure);
	if (value === "hidden") return "hidden";
	if (value === "codemode" || value === "direct" || value === "deferred") return value;
	return name.toLowerCase() === "tooluniverse" ? "codemode" : "deferred";
}

function safeHostFromUrl(rawUrl: string | undefined): string | undefined {
	if (!rawUrl || typeof rawUrl !== "string") return undefined;
	try {
		return new URL(rawUrl).hostname || undefined;
	} catch {
		return undefined;
	}
}

function safePackageHint(command: string | undefined, args: unknown): string | undefined {
	if (typeof command !== "string" || !command.trim()) return undefined;
	const list = Array.isArray(args) ? args.filter((v): v is string => typeof v === "string") : [];
	const pkg = list.find(
		(arg) =>
			arg.trim().length > 0 &&
			!arg.startsWith("-") &&
			!arg.includes("/") &&
			!arg.includes("\\") &&
			!arg.includes("="),
	);
	return pkg ? `${command.trim()} ${pkg.trim()}` : command.trim();
}

function describeServer(name: string, raw: RawMcpServerConfig): string {
	const explicit = typeof raw.description === "string" ? raw.description.trim() : "";
	if (explicit) return explicit;
	const known = KNOWN_MCP_DESCRIPTIONS[name.toLowerCase()];
	if (known) return known;
	const host = safeHostFromUrl(raw.url);
	if (host) return `MCP server ${name} (${host})`;
	const pkg = safePackageHint(raw.command, raw.args);
	if (pkg) return `MCP server ${name} (${pkg})`;
	return `MCP server ${name}`;
}

function readServerMap(filePath: string): Record<string, RawMcpServerConfig> {
	let text: string;
	try {
		text = readFileSync(filePath, "utf8");
	} catch {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const rec = parsed as Record<string, unknown>;
	const map = rec.mcpServers ?? rec.servers;
	if (!map || typeof map !== "object" || Array.isArray(map)) return {};
	return map as Record<string, RawMcpServerConfig>;
}

function mcpConfigPaths(
	agentDir: string,
	cwd?: string,
): Array<{ path: string; scope: "user" | "project"; origin: string }> {
	const paths: Array<{ path: string; scope: "user" | "project"; origin: string }> = [
		{ path: join(agentDir, "mcp.json"), scope: "user", origin: "mcp.json" },
	];
	if (cwd && resolve(cwd) !== resolve(agentDir)) {
		paths.push({ path: join(cwd, ".pi", "mcp.json"), scope: "project", origin: ".pi/mcp.json" });
	}
	return paths;
}

/** Fingerprint of mcp.json mtime/size so edits to mcp.json invalidate the capability index. */
export function mcpConfigFingerprint(agentDir: string, cwd?: string): string {
	const parts = mcpConfigPaths(agentDir, cwd).map(({ path }) => {
		const st = statSync(path, { throwIfNoEntry: false });
		return st ? `${path}:${Math.trunc(st.mtimeMs)}:${st.size}` : `${path}:missing`;
	});
	return fingerprintOf(parts);
}

/**
 * Reads configured MCP servers from `<agentDir>/mcp.json` and optional `<cwd>/.pi/mcp.json` without ever
 * accessing `env` or `headers`, ensuring deferred/codemode servers are visible to the router index.
 */
export function mcpConfigEntries(agentDir: string, cwd?: string): CapabilityEntry[] {
	const byName = new Map<string, CapabilityEntry>();
	for (const { path, scope, origin } of mcpConfigPaths(agentDir, cwd)) {
		const servers = readServerMap(path);
		for (const [rawName, rawCfg] of Object.entries(servers)) {
			const name = rawName.trim();
			if (!name || !rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
			if (rawCfg.enabled === false || rawCfg.disabled === true) continue;
			const exposure = normalizeExposure(rawCfg, name);
			if (exposure === "hidden") continue;
			const description = describeServer(name, rawCfg);
			const readiness = "configured" as const;
			const fingerprint = fingerprintOf(["mcp", name, description, exposure, readiness]);
			byName.set(canonicalMcpServerName(name), {
				key: `mcp:${name}`,
				kind: "mcp",
				name,
				description,
				origin,
				scope,
				exposure,
				readiness,
				tools: [],
				fingerprint,
			});
		}
	}
	return [...byName.values()];
}

/** Merges static mcp.json entries with runtime tool entries, enriching duplicates instead of repeating them. */
export function mergeMcpConfigEntries(
	runtimeEntries: readonly CapabilityEntry[],
	configEntries: readonly CapabilityEntry[],
): CapabilityEntry[] {
	if (configEntries.length === 0) return [...runtimeEntries];
	const configByCanon = new Map(configEntries.map((item) => [canonicalMcpServerName(item.name), item]));
	const seen = new Set<string>();
	const merged = runtimeEntries.map((item) => {
		if (item.kind !== "mcp") return item;
		const canon = canonicalMcpServerName(item.name);
		seen.add(canon);
		const cfg = configByCanon.get(canon);
		const readiness = item.readiness ?? (item.tools.length > 0 ? "registered" : "configured");
		if (!cfg) return item.readiness ? item : { ...item, readiness };
		const description =
			item.description === `MCP server ${item.name}` && cfg.description ? cfg.description : item.description;
		const exposure = item.exposure ?? cfg.exposure;
		return {
			...item,
			description,
			readiness,
			...(exposure ? { exposure } : {}),
			fingerprint: fingerprintOf([
				item.kind,
				item.name,
				description,
				item.path ?? "",
				item.declaredDomain ?? "",
				item.pinned ? "pin" : "",
				exposure ?? "",
				readiness,
				...item.tools,
			]),
		};
	});
	for (const cfg of configEntries) {
		if (!seen.has(canonicalMcpServerName(cfg.name))) merged.push(cfg);
	}
	return merged;
}
