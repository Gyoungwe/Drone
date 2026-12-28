import { accessSync, constants, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { PendingNamespace } from "@earendil-works/pi-coding-agent";
import { type CapabilityEntry, canonicalMcpServerName, createCapabilityEntry } from "./entries.ts";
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
	"gwas-catalog": "GWAS Catalog genome-wide association studies variants traits genetics database",
	pdbe: "EMBL-EBI PDBe protein structure ligands binding sites 3D-Beacons structural biology",
	string: "STRING protein-protein interaction network functional enrichment pathway biology",
	rdkit: "RDKit cheminformatics molecules SMILES descriptors drug discovery chemistry",
	tooluniverse: "Harvard ToolUniverse scientific tools drug discovery genomics proteomics clinical analysis",
	pubmed: "PubMed NCBI biomedical literature citations abstracts search",
	arxiv: "arXiv preprint literature papers LaTeX BibTeX search",
	biorxiv: "bioRxiv medRxiv biology medicine preprint literature search",
	zotero: "Zotero reference library literature citations PDF search",
	consensus: "Consensus peer-reviewed academic literature evidence synthesis",
	context7: "Context7 official library API documentation Scanpy Seurat Nextflow Bioconductor PyTorch",
	deepwiki: "DeepWiki open-source GitHub repository architecture source code documentation",
	huggingface: "Hugging Face models datasets papers Spaces machine learning",
	benchling: "Benchling ELN electronic lab notebook sequences bio-registry",
	biorender: "BioRender scientific figure illustration templates icons",
	linear: "Linear project issue tracking research engineering tasks",
	github: "GitHub repository code issues pull requests workflow",
	notion: "Notion workspace knowledge base meeting notes lab documents",
	"google-drive": "Google Drive shared research documents spreadsheets",
	jupyter: "Jupyter notebook Python data analysis visualization execution",
	galaxy: "UseGalaxy bioinformatics workflow execution platform tools histories datasets 生信计算",
	"r-mcptools": "R statistics bioinformatics mcptools ggplot2 analysis",
	playwright: "Playwright browser web automation page inspection",
	"agent-desktop":
		"agent-desktop computer use desktop automation GUI control accessibility macOS Windows Linux 桌面控制 操作桌面应用",
};

function readExposureString(value: unknown): string {
	if (typeof value === "string") return value.trim().toLowerCase();
	if (!value || typeof value !== "object" || Array.isArray(value)) return "";
	const obj = value as Record<string, unknown>;
	for (const key of ["default", "mode", "exposure", "*"]) {
		if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim().toLowerCase();
	}
	const vals = Object.values(obj).filter((v): v is string => typeof v === "string");
	return vals.length > 0 && vals.every((v) => v.trim().toLowerCase() === "hidden") ? "hidden" : "";
}

function normalizeExposure(raw: RawMcpServerConfig, name: string): McpExposure | "hidden" {
	const value = readExposureString(raw.exposure) || readExposureString(raw.toolExposure);
	if (value === "hidden" || value === "codemode" || value === "direct" || value === "deferred") return value;
	return name.toLowerCase() === "tooluniverse" ? "codemode" : "deferred";
}

function knownMcpDescription(name: string): string | undefined {
	const key = name.toLowerCase().replaceAll("_", "-");
	return KNOWN_MCP_DESCRIPTIONS[key] ?? KNOWN_MCP_DESCRIPTIONS[key.replace(/-(?:mcp|remote|chrome)$/u, "")];
}

function describeServer(name: string, raw: RawMcpServerConfig): string {
	const explicit = typeof raw.description === "string" ? raw.description.trim() : "";
	if (explicit) return explicit;
	const known = knownMcpDescription(name);
	if (known) return known;
	if (typeof raw.url === "string" && raw.url) {
		try {
			const host = new URL(raw.url).hostname;
			if (host) return `MCP server ${name} (${host})`;
		} catch {
			// Invalid URL falls through to command/default hint.
		}
	}
	if (typeof raw.command === "string" && raw.command.trim()) {
		const pkg = Array.isArray(raw.args)
			? raw.args.find(
					(a): a is string => typeof a === "string" && a.trim().length > 0 && !/^(?:-)|[/\\=]/u.test(a),
				)
			: undefined;
		return `MCP server ${name} (${pkg ? `${raw.command.trim()} ${pkg.trim()}` : raw.command.trim()})`;
	}
	return `MCP server ${name}`;
}

function readServerMap(filePath: string): Record<string, RawMcpServerConfig> {
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const map = (parsed as Record<string, unknown>).mcpServers ?? (parsed as Record<string, unknown>).servers;
		return map && typeof map === "object" && !Array.isArray(map)
			? (map as Record<string, RawMcpServerConfig>)
			: {};
	} catch {
		return {};
	}
}

function mcpConfigPaths(agentDir: string, cwd?: string) {
	const paths: Array<{ path: string; scope: "user" | "project"; origin: string }> = [
		{ path: join(agentDir, "mcp.json"), scope: "user", origin: "mcp.json" },
	];
	if (cwd && resolve(cwd) !== resolve(agentDir))
		paths.push({ path: join(cwd, ".pi", "mcp.json"), scope: "project", origin: ".pi/mcp.json" });
	return paths;
}

/** Fingerprint of mcp.json mtime/size so edits to mcp.json invalidate the capability index. */
export function mcpConfigFingerprint(agentDir: string, cwd?: string): string {
	return fingerprintOf(
		mcpConfigPaths(agentDir, cwd).map(({ path }) => {
			const st = statSync(path, { throwIfNoEntry: false });
			return st ? `${path}:${Math.trunc(st.mtimeMs)}:${st.size}` : `${path}:missing`;
		}),
	);
}

function hasManagedAgentDesktopActive(agentDir: string): boolean {
	const dDir = join(agentDir, "drone");
	const settingsPath = join(dDir, "nsh", "settings.json");
	let persisted: boolean | undefined;
	try {
		if (!lstatSync(settingsPath).isSymbolicLink()) {
			const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
			if (typeof parsed.computerUseEnabled === "boolean") persisted = parsed.computerUseEnabled;
		}
	} catch {
		// Unset preference falls back to bundled availability.
	}
	if (persisted === false) return false;
	const binName = process.platform === "win32" ? "agent-desktop.exe" : "agent-desktop";
	const execDir = dirname(process.execPath);
	const resDir = dirname(execDir);
	const bundled =
		basename(execDir).toLowerCase() === "runtime" && basename(resDir).toLowerCase() === "resources"
			? join(resDir, "bin", binName)
			: undefined;
	const isExec = (p: string | undefined) => {
		if (!p) return false;
		try {
			const st = lstatSync(p);
			if (st.isSymbolicLink() || !st.isFile()) return false;
			if (process.platform !== "win32") accessSync(p, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	};
	if (isExec(bundled)) return true;
	if (persisted !== true) return false;
	return (
		isExec(join(dDir, "bin", binName)) &&
		Boolean(statSync(join(dDir, "bin", "agent-desktop.meta.json"), { throwIfNoEntry: false })?.isFile())
	);
}

/**
 * Reads configured MCP servers from `<agentDir>/mcp.json` and optional `<cwd>/.pi/mcp.json` without ever
 * accessing `env` or `headers`, ensuring deferred/codemode servers are visible to the router index.
 */
export function mcpConfigEntries(agentDir: string, cwd?: string): CapabilityEntry[] {
	const byName = new Map<string, CapabilityEntry>();
	let userDefinedAgentDesktop = false;
	for (const { path, scope, origin } of mcpConfigPaths(agentDir, cwd)) {
		for (const [rawName, rawCfg] of Object.entries(readServerMap(path))) {
			const name = rawName.trim();
			if (!name || !rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) continue;
			if (canonicalMcpServerName(name) === "agent-desktop") userDefinedAgentDesktop = true;
			if (rawCfg.enabled === false || rawCfg.disabled === true) continue;
			const exposure = normalizeExposure(rawCfg, name);
			if (exposure === "hidden") continue;
			byName.set(
				canonicalMcpServerName(name),
				createCapabilityEntry({
					kind: "mcp",
					name,
					description: describeServer(name, rawCfg),
					origin,
					scope,
					exposure,
					readiness: "configured",
					tools: [],
				}),
			);
		}
	}
	if (!userDefinedAgentDesktop && !byName.has("agent-desktop") && hasManagedAgentDesktopActive(agentDir)) {
		byName.set(
			"agent-desktop",
			createCapabilityEntry({
				kind: "mcp",
				name: "agent-desktop",
				description: KNOWN_MCP_DESCRIPTIONS["agent-desktop"] ?? "agent-desktop computer use",
				origin: "drone-managed",
				scope: "user",
				exposure: "deferred",
				readiness: "configured",
				tools: [],
			}),
		);
	}
	return [...byName.values()];
}

/** Converts Pi 1.10.0 `pi.getPendingNamespaces()` MCP namespaces into `pending` capability entries. */
export function pendingMcpEntries(pending: readonly PendingNamespace[]): CapabilityEntry[] {
	return pending.flatMap(({ namespace }) => {
		if (!namespace.name.startsWith("mcp__")) return [];
		const name = namespace.aliases?.[0]?.trim() || namespace.name.slice(5);
		if (!name) return [];
		return [
			createCapabilityEntry({
				kind: "mcp",
				name,
				description: namespace.description?.trim() || knownMcpDescription(name) || `MCP server ${name}`,
				origin: "mcp",
				scope: "user",
				readiness: "pending",
				tools: [],
			}),
		];
	});
}

function enrichMcpEntry(
	item: CapabilityEntry,
	extra: CapabilityEntry | undefined,
	readiness: NonNullable<CapabilityEntry["readiness"]>,
): CapabilityEntry {
	const { key: _k, fingerprint: _f, ...rest } = item;
	const description =
		item.description === `MCP server ${item.name}` && extra?.description
			? extra.description
			: item.description;
	const exposure = item.exposure ?? extra?.exposure;
	return createCapabilityEntry({ ...rest, description, readiness, ...(exposure ? { exposure } : {}) });
}

/** Merges runtime, Pi pending-namespace, and static mcp.json entries (`registered` > `pending` > `configured`). */
export function mergeMcpConfigEntries(
	runtimeEntries: readonly CapabilityEntry[],
	configEntries: readonly CapabilityEntry[],
	pendingEntries: readonly CapabilityEntry[] = [],
): CapabilityEntry[] {
	if (configEntries.length === 0 && pendingEntries.length === 0) return [...runtimeEntries];
	const configByCanon = new Map(configEntries.map((item) => [canonicalMcpServerName(item.name), item]));
	const pendingByCanon = new Map(pendingEntries.map((item) => [canonicalMcpServerName(item.name), item]));
	const seen = new Set<string>();
	const merged = runtimeEntries.map((item) => {
		if (item.kind !== "mcp") return item;
		const canon = canonicalMcpServerName(item.name);
		seen.add(canon);
		const extra = configByCanon.get(canon) ?? pendingByCanon.get(canon);
		const readiness = item.readiness ?? (item.tools.length > 0 ? "registered" : "configured");
		return extra || !item.readiness ? enrichMcpEntry(item, extra, readiness) : item;
	});
	for (const candidate of [...configEntries, ...pendingEntries]) {
		const canon = canonicalMcpServerName(candidate.name);
		if (seen.has(canon)) continue;
		seen.add(canon);
		const pending = candidate.readiness === "configured" ? pendingByCanon.get(canon) : undefined;
		merged.push(pending ? enrichMcpEntry(candidate, pending, "pending") : candidate);
	}
	return merged;
}
