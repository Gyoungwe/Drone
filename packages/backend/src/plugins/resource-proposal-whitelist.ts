import { hasControlChar } from "@gyoungwe/drone-contracts";
import type {
	PermissionResourceProposalContext,
	ResourceProposalType,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { type CachedBioContextItem, probeLocalRuntimes } from "../nsh-host/handlers/biocontext-classifier";
import { isBlockedConnectorVendor } from "../nsh-host/handlers/connectors-registry-parsers";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { getOfflineCuratedItems, type RawCatalogItem } from "../nsh-host/handlers/skills-catalog-data";
import { isValidSkillSlug } from "../nsh-host/handlers/skills-security";
import type { SkillCatalogSourceInfo } from "../nsh-host/types";
import { mcpSettings } from "../session-engine/mcp-settings";
import { defaultLocalAgPluginsDir } from "./local-ag-discovery";
import { isIsolatedCredentialSkill } from "./managed-env-hint";
import type { RedundancyAuditItem } from "./redundancy-auditor";
import { type InstalledPluginRecord, PluginRegistryStore } from "./registry";
import {
	buildMcpInstallBinding,
	buildPackApprovalBinding,
	computeVerifiedMcpConfigDigest,
	type LocalAgSyncTarget,
	type ResourceApprovalBinding,
	resolveLocalAgProposalTargetSync,
	selectInstalledPackRecord,
} from "./resource-proposal-binding";
import {
	buildLocalAgContext,
	buildMcpContext,
	buildPackContext,
	buildSkillContext,
	loadAuditedBioContextItems,
	PRIMARY_SOURCE_MAP,
} from "./resource-proposal-contexts";
import { resolveDedupTarget, resolveUpdateTarget } from "./resource-proposal-whitelist-extra";
import { getSciencePack, type SciencePackDefinition } from "./science-packs";

export type ResolvedProposalTarget =
	| {
			readonly kind: "pack";
			readonly targetId: string;
			readonly canonicalKey: string;
			readonly proposalType: "install_missing" | "enable_existing";
			readonly pack: SciencePackDefinition;
			readonly installedRecord?: InstalledPluginRecord;
			readonly approvalBinding: ResourceApprovalBinding;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "skill";
			readonly targetId: string;
			readonly canonicalKey: string;
			readonly proposalType: "install_missing";
			readonly source: SkillCatalogSourceInfo;
			readonly item: RawCatalogItem;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "mcp";
			readonly targetId: string;
			readonly canonicalKey: string;
			readonly proposalType: "install_missing" | "enable_existing";
			readonly item: CachedBioContextItem;
			readonly approvalBinding: ResourceApprovalBinding;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "local_ag";
			readonly targetId: string;
			readonly canonicalKey: string;
			readonly proposalType: "install_missing";
			readonly localAg: LocalAgSyncTarget;
			readonly approvalBinding: ResourceApprovalBinding;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "update_plugin";
			readonly targetId: string;
			readonly canonicalKey: string;
			readonly proposalType: "update_upstream";
			readonly record: InstalledPluginRecord;
			readonly latestCommit: string;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "update_skill";
			readonly targetId: string;
			readonly canonicalKey: string;
			readonly proposalType: "update_upstream";
			readonly slug: string;
			readonly repo: string;
			readonly latestCommit: string;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "dedup";
			readonly targetId: string;
			readonly canonicalKey: string;
			readonly proposalType: "dedup_archive";
			readonly item: RedundancyAuditItem;
			readonly context: PermissionResourceProposalContext;
	  };

export type WhitelistResult =
	| { readonly ok: true; readonly target: ResolvedProposalTarget }
	| { readonly ok: false; readonly code: "UNTRUSTED_PROPOSAL_TARGET"; readonly error: string };

export interface WhitelistResolveOptions {
	readonly projectTrusted?: boolean;
	readonly localAgPluginsDir?: string;
}

const UNSAFE_TARGET_RE =
	/(?:https?:\/\/|git\+|ssh:\/\/|file:\/\/|ftp:\/\/|data:|javascript:|\.\.|\\|%[0-9a-f]{2}|[;|&$`<>'"!?*\s])/iu;
const ALLOWED_ASCII_TARGET_RE = /^[a-zA-Z0-9._:/-]+$/u;

const reject = (error: string): WhitelistResult => ({ ok: false, code: "UNTRUSTED_PROPOSAL_TARGET", error });

function hasInvalidSyntax(raw: string): boolean {
	if (!raw || raw.length > 200 || !ALLOWED_ASCII_TARGET_RE.test(raw)) return true;
	if (hasControlChar(raw, { includeLineSeparators: true }) || UNSAFE_TARGET_RE.test(raw)) return true;
	if (isBlockedConnectorVendor([raw])) return true;
	return raw
		.split(/[:/]/u)
		.some((s) => !s || s === "." || s === ".." || s.startsWith("-") || isPrototypeKey(s.toLowerCase()));
}

function resolvePackTarget(
	agentDir: string,
	cwd: string,
	proposalType: ResourceProposalType,
	targetId: string,
	projectTrusted: boolean,
): WhitelistResult {
	if (proposalType !== "install_missing" && proposalType !== "enable_existing") {
		return reject(`Proposal type "${proposalType}" is incompatible with builtin pack target`);
	}
	const rawPackId = targetId.slice("pack:builtin:".length).toLowerCase();
	const pack = getSciencePack(rawPackId);
	if (!pack || pack.packId !== rawPackId) return reject(`Unknown builtin science pack: ${rawPackId}`);
	const canonicalId = `pack:builtin:${pack.packId}`;
	const installed = selectInstalledPackRecord(
		new PluginRegistryStore(agentDir).read().plugins,
		pack.pluginKey,
		cwd,
		projectTrusted,
	);
	if (proposalType === "enable_existing" && !installed) {
		return reject(`Pack "${pack.pluginKey}" is not installed locally`);
	}
	const approvalBinding = buildPackApprovalBinding(pack, installed, cwd);
	const currentlyDisabledGlobally = Boolean(installed && !installed.enabled && installed.scope === "global");
	const context = buildPackContext(pack, proposalType, probeLocalRuntimes(), {
		agentDir,
		currentlyDisabledGlobally,
		metadata: {
			...(approvalBinding.installId ? { installId: approvalBinding.installId } : {}),
			...(approvalBinding.version ? { version: approvalBinding.version } : {}),
			scope: approvalBinding.scope,
			effectiveConfigDigest: approvalBinding.effectiveConfigDigest,
		},
	});
	return {
		ok: true,
		target: {
			kind: "pack",
			targetId: canonicalId,
			canonicalKey: canonicalId.toLowerCase(),
			proposalType,
			pack,
			...(installed ? { installedRecord: installed } : {}),
			approvalBinding,
			context,
		},
	};
}

function resolveSkillTarget(proposalType: ResourceProposalType, targetId: string): WhitelistResult {
	if (proposalType !== "install_missing") return reject("Skill target only supports install_missing");
	const rest = targetId.slice("skill:".length);
	const sep = rest.indexOf(":");
	if (sep <= 0 || rest.includes(":", sep + 1)) return reject("Malformed skill targetId");
	const [sourceId, slug] = [rest.slice(0, sep), rest.slice(sep + 1)];
	const source = PRIMARY_SOURCE_MAP.get(sourceId);
	if (!source || !isValidSkillSlug(slug) || isIsolatedCredentialSkill(slug)) {
		return reject(`Skill source or slug is not in champion whitelist: ${targetId}`);
	}
	const item = getOfflineCuratedItems(source).find((i) => i.slug.toLowerCase() === slug.toLowerCase());
	if (!item || isBlockedConnectorVendor([source.repo, item.slug, item.homepageUrl])) {
		return reject(`Skill "${slug}" is not present in verified catalog "${sourceId}"`);
	}
	const canonicalId = `skill:${source.id}:${item.slug}`;
	return {
		ok: true,
		target: {
			kind: "skill",
			targetId: canonicalId,
			canonicalKey: canonicalId.toLowerCase(),
			proposalType,
			source,
			item,
			context: buildSkillContext(source, item, probeLocalRuntimes()),
		},
	};
}

function resolveMcpTarget(
	agentDir: string,
	cwd: string,
	proposalType: ResourceProposalType,
	targetId: string,
	projectTrusted: boolean,
): WhitelistResult {
	if (proposalType !== "install_missing" && proposalType !== "enable_existing") {
		return reject(`Proposal type "${proposalType}" is incompatible with BioContext MCP target`);
	}
	const mcpId = targetId.slice("mcp:biocontext:".length);
	const item = loadAuditedBioContextItems(agentDir).find(
		(i) => i.id.toLowerCase() === mcpId.toLowerCase() || i.serverName.toLowerCase() === mcpId.toLowerCase(),
	);
	if (!item) return reject(`BioContext MCP "${mcpId}" is not in audited whitelist`);
	let approvalBinding = buildMcpInstallBinding(item);
	if (proposalType === "enable_existing") {
		const installed = mcpSettings(agentDir, { cwd, projectTrusted })
			.list()
			.find((m) => m.name.toLowerCase() === item.serverName.toLowerCase());
		if (!installed) return reject(`BioContext MCP "${item.serverName}" is not installed locally`);
		const mcpScope = installed.scope === "project" ? "project" : "global";
		const verified = computeVerifiedMcpConfigDigest(
			installed.name,
			mcpScope,
			installed.config as unknown as Record<string, unknown>,
			mcpScope === "project" ? cwd : undefined,
		);
		if (!verified.ok) return reject(verified.reason);
		approvalBinding = {
			scope: mcpScope,
			...(mcpScope === "project" ? { projectCwd: cwd } : {}),
			installId: installed.name,
			version: item.id,
			effectiveConfigDigest: verified.digest,
		};
	}
	const canonicalId = `mcp:biocontext:${item.id}`;
	return {
		ok: true,
		target: {
			kind: "mcp",
			targetId: canonicalId,
			canonicalKey: canonicalId.toLowerCase(),
			proposalType,
			item,
			approvalBinding,
			context: buildMcpContext(item, proposalType, probeLocalRuntimes(), {
				scope: approvalBinding.scope,
				...(approvalBinding.installId ? { installId: approvalBinding.installId } : {}),
				effectiveConfigDigest: approvalBinding.effectiveConfigDigest,
			}),
		},
	};
}

function resolveLocalAgTarget(
	proposalType: ResourceProposalType,
	targetId: string,
	pluginsDir: string,
): WhitelistResult {
	if (proposalType !== "install_missing") return reject("local_ag target only supports install_missing");
	const pluginId = targetId.slice("local_ag:".length);
	const info = resolveLocalAgProposalTargetSync(pluginsDir, pluginId);
	if (!info) return reject(`Local Antigravity plugin "${pluginId}" is unavailable or untrusted`);
	const canonicalId = `local_ag:${info.pluginId}`;
	return {
		ok: true,
		target: {
			kind: "local_ag",
			targetId: canonicalId,
			canonicalKey: canonicalId.toLowerCase(),
			proposalType,
			localAg: info,
			approvalBinding: {
				scope: "global",
				installId: info.pluginId,
				version: info.version,
				effectiveConfigDigest: info.effectiveConfigDigest,
			},
			context: buildLocalAgContext(canonicalId, info, probeLocalRuntimes()),
		},
	};
}

/** Strict controlled whitelist validator for `capability_acquire({ action: "propose" })`. */
export function resolveTrustedProposalTarget(
	agentDir: string,
	cwd: string,
	proposalType: ResourceProposalType,
	rawTargetId: string,
	options: WhitelistResolveOptions = {},
): WhitelistResult {
	if (typeof rawTargetId !== "string" || hasInvalidSyntax(rawTargetId)) {
		return reject(`Rejected untrusted proposal targetId: ${String(rawTargetId).slice(0, 80)}`);
	}
	const trusted = options.projectTrusted === true;
	if (rawTargetId.startsWith("pack:builtin:"))
		return resolvePackTarget(agentDir, cwd, proposalType, rawTargetId, trusted);
	if (rawTargetId.startsWith("skill:")) return resolveSkillTarget(proposalType, rawTargetId);
	if (rawTargetId.startsWith("mcp:biocontext:"))
		return resolveMcpTarget(agentDir, cwd, proposalType, rawTargetId, trusted);
	if (rawTargetId.startsWith("local_ag:")) {
		return resolveLocalAgTarget(
			proposalType,
			rawTargetId,
			options.localAgPluginsDir ?? defaultLocalAgPluginsDir(),
		);
	}
	if (rawTargetId.startsWith("update:"))
		return resolveUpdateTarget(agentDir, cwd, proposalType, rawTargetId, trusted);
	if (rawTargetId.startsWith("dedup:")) return resolveDedupTarget(agentDir, proposalType, rawTargetId, cwd);
	return reject(`Unsupported proposal targetId prefix: ${rawTargetId}`);
}
