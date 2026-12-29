import type {
	PermissionResourceProposalContext,
	ResourceProposalType,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { probeLocalRuntimes } from "../nsh-host/handlers/biocontext-classifier";
import { isBlockedConnectorVendor } from "../nsh-host/handlers/connectors-registry-parsers";
import { getOfflineCuratedItems } from "../nsh-host/handlers/skills-catalog-data";
import type { BioContextRuntimeAvailability } from "../nsh-host/types";
import { mcpSettings } from "../session-engine/mcp-settings";
import { isIsolatedCredentialSkill } from "./managed-env-hint";
import { auditRedundancy } from "./redundancy-auditor";
import { computePluginAvailability, type InstalledPluginRecord, PluginRegistryStore } from "./registry";
import {
	buildDedupContext,
	buildMcpContext,
	buildPackContext,
	buildSkillContext,
	buildUpdatePluginContext,
	loadAuditedBioContextItems,
	loadUpstreamCache,
	PRIMARY_SKILL_SOURCES,
	resolvePluginUpstreamKey,
	scanInstalledSkillsSync,
} from "./resource-proposal-contexts";
import { SCIENCE_PACKS } from "./science-packs";

export type CatalogInspectKind = "pack" | "skill" | "mcp" | "update" | "redundancy";
export interface InspectCatalogInput {
	readonly query?: string;
	readonly domain?: string;
	readonly kinds?: readonly CatalogInspectKind[];
	readonly limit?: number;
	readonly projectTrusted?: boolean;
}
export interface CatalogCandidate {
	readonly proposalTargetId: string;
	readonly kind: CatalogInspectKind;
	readonly status: "missing" | "disabled" | "enabled" | "outdated" | "redundant";
	readonly recommendedProposalType?: ResourceProposalType;
	readonly title: string;
	readonly description: string;
	readonly sourceRepo: string;
	readonly sourceOrigin?: PermissionResourceProposalContext["sourceOrigin"];
	readonly license: string;
	readonly itemCountSummary: string;
	readonly runtimeBadge: string;
	readonly runtimeReady: boolean;
	readonly securityBadge: string;
	readonly diffSummary?: string;
}

const ALL_KINDS: readonly CatalogInspectKind[] = ["pack", "skill", "mcp", "update", "redundancy"];
const DOMAIN_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
	"literature-web": ["literature", "pubmed", "arxiv", "citation", "paper", "biorxiv", "openalex"],
	genomics: [
		"genomics",
		"alphagenome",
		"variant",
		"clinvar",
		"gtex",
		"ensembl",
		"gnomad",
		"rnaseq",
		"single-cell",
	],
	"data-compute": ["compute", "dataset", "curator", "ontology", "ols", "quickgo", "quarto", "ggplot2"],
	"imaging-medical": ["clinical", "openfda", "opentargets", "trial", "drug", "napari"],
	chemistry: ["structure", "chembl", "pubchem", "rdkit", "alphafold", "protein", "docking"],
};

const matches = (text: string, q: string, kws: readonly string[]): boolean => {
	const hay = text.toLowerCase();
	const qOk =
		!q ||
		q
			.split(/\s+/u)
			.filter(Boolean)
			.every((t) => hay.includes(t));
	return qOk && (kws.length === 0 || kws.some((k) => hay.includes(k)));
};

function toCandidate(
	kind: CatalogInspectKind,
	status: CatalogCandidate["status"],
	ctx: PermissionResourceProposalContext,
	description: string,
	recommendedProposalType?: ResourceProposalType,
): CatalogCandidate {
	return {
		proposalTargetId: ctx.targetId ?? "",
		kind,
		status,
		...(recommendedProposalType ? { recommendedProposalType } : {}),
		title: ctx.title ?? "",
		description,
		sourceRepo: ctx.sourceRepo ?? "",
		...(ctx.sourceOrigin ? { sourceOrigin: ctx.sourceOrigin } : {}),
		license: ctx.license ?? "",
		itemCountSummary: ctx.itemCountSummary ?? "",
		runtimeBadge: ctx.runtimeBadge ?? "",
		runtimeReady: Boolean(ctx.runtimeReady),
		securityBadge: ctx.securityBadge ?? "",
		...(ctx.diffSummary ? { diffSummary: ctx.diffSummary } : {}),
	};
}

function collectPacks(
	agentDir: string,
	installed: ReadonlyMap<string, InstalledPluginRecord>,
	cwd: string,
	rt: BioContextRuntimeAvailability,
	q: string,
	kws: readonly string[],
): CatalogCandidate[] {
	const out: CatalogCandidate[] = [];
	for (const pack of SCIENCE_PACKS) {
		const hay = [
			pack.packId,
			...pack.name,
			...pack.category,
			...pack.description,
			pack.sourcesSummary,
			...pack.skills,
		].join(" ");
		if (!matches(hay, q, kws)) continue;
		const rec = installed.get(pack.pluginKey);
		const avail = computePluginAvailability(rec, { cwd });
		const status = !avail.installed ? "missing" : avail.enabledInProject ? "enabled" : "disabled";
		const pType =
			status === "missing" ? "install_missing" : status === "disabled" ? "enable_existing" : undefined;
		out.push(
			toCandidate(
				"pack",
				status,
				buildPackContext(pack, pType ?? "install_missing", rt, {
					agentDir,
					currentlyDisabledGlobally: Boolean(rec && !rec.enabled && rec.scope === "global"),
				}),
				pack.description[0],
				pType,
			),
		);
	}
	return out;
}

function collectSkills(
	agentDir: string,
	cwd: string,
	rt: BioContextRuntimeAvailability,
	q: string,
	kws: readonly string[],
	projectTrusted: boolean,
): CatalogCandidate[] {
	const installed = scanInstalledSkillsSync(agentDir, cwd, projectTrusted);
	const out: CatalogCandidate[] = [];
	for (const source of PRIMARY_SKILL_SOURCES) {
		for (const item of getOfflineCuratedItems(source)) {
			if (isIsolatedCredentialSkill(item.slug) || isBlockedConnectorVendor([source.repo, item.slug]))
				continue;
			const hay = [source.id, source.repo, item.slug, item.name, item.description, ...item.tags].join(" ");
			if (!matches(hay, q, kws)) continue;
			const has = installed.has(item.slug.toLowerCase());
			out.push(
				toCandidate(
					"skill",
					has ? "enabled" : "missing",
					buildSkillContext(source, item, rt),
					item.description,
					has ? undefined : "install_missing",
				),
			);
		}
	}
	return out;
}

function collectMcps(
	agentDir: string,
	rt: BioContextRuntimeAvailability,
	q: string,
	kws: readonly string[],
): CatalogCandidate[] {
	const installed = mcpSettings(agentDir).list();
	const out: CatalogCandidate[] = [];
	for (const item of loadAuditedBioContextItems(agentDir)) {
		const hay = [
			item.id,
			item.serverName,
			item.name,
			item.description,
			item.direction,
			...(item.keywords ?? []),
		].join(" ");
		if (!matches(hay, q, kws)) continue;
		const match = installed.find((m) => m.name.toLowerCase() === item.serverName.toLowerCase());
		const status = !match ? "missing" : match.config.enabled === false ? "disabled" : "enabled";
		const pType =
			status === "missing" ? "install_missing" : status === "disabled" ? "enable_existing" : undefined;
		out.push(
			toCandidate(
				"mcp",
				status,
				buildMcpContext(item, pType ?? "install_missing", rt),
				item.description,
				pType,
			),
		);
	}
	return out;
}

function collectUpdates(
	agentDir: string,
	plugins: readonly InstalledPluginRecord[],
	q: string,
	kws: readonly string[],
): CatalogCandidate[] {
	const out: CatalogCandidate[] = [];
	const cache = loadUpstreamCache(agentDir);
	for (const rec of plugins) {
		const up = resolvePluginUpstreamKey(rec);
		const entry = up && Object.hasOwn(cache, up.key) ? cache[up.key] : undefined;
		if (!up || !entry?.latestCommitSha) continue;
		if (up.current && entry.latestCommitSha.toLowerCase().startsWith(up.current.toLowerCase())) continue;
		const hay = [rec.installId, rec.pluginKey, ...rec.manifest.name, up.repo, entry.commitMessage ?? ""].join(
			" ",
		);
		if (!matches(hay, q, kws)) continue;
		const diff = `${up.current?.slice(0, 8) ?? "unknown"} → ${entry.latestCommitSha.slice(0, 8)}${entry.commitMessage ? ` · ${entry.commitMessage}` : ""}`;
		out.push(
			toCandidate(
				"update",
				"outdated",
				buildUpdatePluginContext(`update:${rec.installId}`, rec, up.repo, diff),
				diff,
				"update_upstream",
			),
		);
	}
	return out;
}

function collectRedundancy(
	agentDir: string,
	cwd: string,
	q: string,
	kws: readonly string[],
): CatalogCandidate[] {
	const out: CatalogCandidate[] = [];
	for (const item of auditRedundancy(agentDir, { cwd }).archivableItems) {
		const hay = [
			item.id,
			item.name,
			item.relativePath ?? "",
			item.authoritativeReplacement ?? "",
			item.reason.zh,
		].join(" ");
		if (!matches(hay, q, kws)) continue;
		out.push(
			toCandidate(
				"redundancy",
				"redundant",
				buildDedupContext(`dedup:${item.id}`, item),
				item.reason.zh,
				"dedup_archive",
			),
		);
	}
	return out;
}

/** Fast read-only catalog inspection (< 80ms P95, local cache only, zero network, zero disk writes). */
export function inspectResourceCatalog(agentDir: string, cwd: string, input: InspectCatalogInput = {}) {
	const q = (input.query ?? "").trim().toLowerCase();
	const domain = (input.domain ?? "").trim().toLowerCase();
	const kws = domain && Object.hasOwn(DOMAIN_KEYWORDS, domain) ? (DOMAIN_KEYWORDS[domain] ?? []) : [];
	const kinds = new Set<CatalogInspectKind>(input.kinds?.length ? input.kinds : ALL_KINDS);
	const limit = Math.min(25, Math.max(1, Math.trunc(input.limit ?? 10)));
	const rt = probeLocalRuntimes();
	const registry = new PluginRegistryStore(agentDir).read();
	const installed = new Map(registry.plugins.map((p) => [p.pluginKey, p]));
	const candidates: CatalogCandidate[] = [
		...(kinds.has("pack") ? collectPacks(agentDir, installed, cwd, rt, q, kws) : []),
		...(kinds.has("skill") ? collectSkills(agentDir, cwd, rt, q, kws, input.projectTrusted === true) : []),
		...(kinds.has("mcp") ? collectMcps(agentDir, rt, q, kws) : []),
		...(kinds.has("update") ? collectUpdates(agentDir, registry.plugins, q, kws) : []),
		...(kinds.has("redundancy") ? collectRedundancy(agentDir, cwd, q, kws) : []),
	];
	return {
		action: "inspect_catalog" as const,
		query: q,
		...(domain ? { domain } : {}),
		runtimeAvailability: rt,
		totalMatched: candidates.length,
		candidates: candidates.slice(0, limit),
	};
}
