import { lstatSync } from "node:fs";
import { join } from "node:path";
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
import { isIsolatedCredentialSkill } from "./managed-env-hint";
import { auditRedundancy, type RedundancyAuditItem } from "./redundancy-auditor";
import { type InstalledPluginRecord, PluginRegistryStore } from "./registry";
import {
	buildDedupContext,
	buildMcpContext,
	buildPackContext,
	buildSkillContext,
	buildUpdatePluginContext,
	loadAuditedBioContextItems,
	loadUpstreamCache,
	PRIMARY_SOURCE_MAP,
	resolvePluginUpstreamKey,
	scanInstalledSkillsSync,
} from "./resource-proposal-contexts";
import { getSciencePack, type SciencePackDefinition } from "./science-packs";
import { makeUpstreamKey } from "./upstream-tracker";

export type ResolvedProposalTarget =
	| {
			readonly kind: "pack";
			readonly targetId: string;
			readonly proposalType: "install_missing" | "enable_existing";
			readonly pack: SciencePackDefinition;
			readonly installedRecord?: InstalledPluginRecord;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "skill";
			readonly targetId: string;
			readonly proposalType: "install_missing";
			readonly source: SkillCatalogSourceInfo;
			readonly item: RawCatalogItem;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "mcp";
			readonly targetId: string;
			readonly proposalType: "install_missing" | "enable_existing";
			readonly item: CachedBioContextItem;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "update_plugin";
			readonly targetId: string;
			readonly proposalType: "update_upstream";
			readonly record: InstalledPluginRecord;
			readonly latestCommit: string;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "update_skill";
			readonly targetId: string;
			readonly proposalType: "update_upstream";
			readonly slug: string;
			readonly repo: string;
			readonly latestCommit: string;
			readonly context: PermissionResourceProposalContext;
	  }
	| {
			readonly kind: "dedup";
			readonly targetId: string;
			readonly proposalType: "dedup_archive";
			readonly item: RedundancyAuditItem;
			readonly context: PermissionResourceProposalContext;
	  };

export type WhitelistResult =
	| { readonly ok: true; readonly target: ResolvedProposalTarget }
	| { readonly ok: false; readonly code: "UNTRUSTED_PROPOSAL_TARGET"; readonly error: string };

const UNSAFE_TARGET_RE =
	/(?:https?:\/\/|git\+|ssh:\/\/|file:\/\/|ftp:\/\/|data:|javascript:|\.\.|\\|[;|&$`<>'"!?*\s])/iu;

const reject = (error: string): WhitelistResult => ({ ok: false, code: "UNTRUSTED_PROPOSAL_TARGET", error });

function hasInvalidSyntax(raw: string): boolean {
	if (!raw || raw.length > 200) return true;
	if (hasControlChar(raw, { includeLineSeparators: true }) || UNSAFE_TARGET_RE.test(raw)) return true;
	if (isBlockedConnectorVendor([raw])) return true;
	return raw.split(/[:/]/u).some((s) => !s || s === "." || s === ".." || isPrototypeKey(s.toLowerCase()));
}

function resolvePackTarget(
	agentDir: string,
	proposalType: ResourceProposalType,
	targetId: string,
): WhitelistResult {
	if (proposalType !== "install_missing" && proposalType !== "enable_existing") {
		return reject(`Proposal type "${proposalType}" is incompatible with builtin pack target`);
	}
	const packId = targetId.slice("pack:builtin:".length);
	const pack = getSciencePack(packId);
	if (!pack || pack.packId !== packId) return reject(`Unknown builtin science pack: ${packId}`);
	const installed = new PluginRegistryStore(agentDir)
		.read()
		.plugins.find((p) => p.pluginKey === pack.pluginKey);
	if (proposalType === "enable_existing" && !installed) {
		return reject(`Pack "${pack.pluginKey}" is not installed locally`);
	}
	const context = buildPackContext(pack, proposalType, probeLocalRuntimes());
	return {
		ok: true,
		target: {
			kind: "pack",
			targetId,
			proposalType,
			pack,
			...(installed ? { installedRecord: installed } : {}),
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
	return {
		ok: true,
		target: {
			kind: "skill",
			targetId,
			proposalType,
			source,
			item,
			context: buildSkillContext(source, item, probeLocalRuntimes()),
		},
	};
}

function resolveMcpTarget(
	agentDir: string,
	proposalType: ResourceProposalType,
	targetId: string,
): WhitelistResult {
	if (proposalType !== "install_missing" && proposalType !== "enable_existing") {
		return reject(`Proposal type "${proposalType}" is incompatible with BioContext MCP target`);
	}
	const mcpId = targetId.slice("mcp:biocontext:".length);
	const item = loadAuditedBioContextItems(agentDir).find(
		(i) => i.id.toLowerCase() === mcpId.toLowerCase() || i.serverName.toLowerCase() === mcpId.toLowerCase(),
	);
	if (!item) return reject(`BioContext MCP "${mcpId}" is not in audited whitelist`);
	if (proposalType === "enable_existing") {
		const installed = mcpSettings(agentDir)
			.list()
			.find((m) => m.name.toLowerCase() === item.serverName.toLowerCase());
		if (!installed) return reject(`BioContext MCP "${item.serverName}" is not installed locally`);
	}
	return {
		ok: true,
		target: {
			kind: "mcp",
			targetId,
			proposalType,
			item,
			context: buildMcpContext(item, proposalType, probeLocalRuntimes()),
		},
	};
}

function resolveUpdateTarget(
	agentDir: string,
	cwd: string,
	proposalType: ResourceProposalType,
	targetId: string,
): WhitelistResult {
	if (proposalType !== "update_upstream")
		return reject("Update target requires update_upstream proposalType");
	const key = targetId.slice("update:".length);
	const cache = loadUpstreamCache(agentDir);
	const rec = new PluginRegistryStore(agentDir)
		.read()
		.plugins.find((p) => p.installId === key || p.pluginKey === key);
	if (rec) {
		const up = resolvePluginUpstreamKey(rec);
		const entry = up && Object.hasOwn(cache, up.key) ? cache[up.key] : undefined;
		if (!up || !entry?.latestCommitSha) return reject(`No verified upstream update cached for ${key}`);
		const diffSummary = `${up.current?.slice(0, 8) ?? "unknown"} → ${entry.latestCommitSha.slice(0, 8)}${entry.commitMessage ? ` · ${entry.commitMessage}` : ""}`;
		return {
			ok: true,
			target: {
				kind: "update_plugin",
				targetId,
				proposalType,
				record: rec,
				latestCommit: entry.latestCommitSha,
				context: buildUpdatePluginContext(targetId, rec, up.repo, diffSummary),
			},
		};
	}
	const skillInfo = isValidSkillSlug(key)
		? scanInstalledSkillsSync(agentDir, cwd).get(key.toLowerCase())
		: undefined;
	if (skillInfo?.repo && !isBlockedConnectorVendor([skillInfo.repo, key])) {
		const [owner, repoName] = skillInfo.repo.split("/");
		const uKey = owner && repoName ? makeUpstreamKey(owner, repoName, skillInfo.ref ?? "HEAD") : "";
		const entry = uKey && Object.hasOwn(cache, uKey) ? cache[uKey] : undefined;
		if (entry?.latestCommitSha) {
			const diffSummary = `${skillInfo.commitSha?.slice(0, 8) ?? "unknown"} → ${entry.latestCommitSha.slice(0, 8)}`;
			return {
				ok: true,
				target: {
					kind: "update_skill",
					targetId,
					proposalType,
					slug: key,
					repo: skillInfo.repo,
					latestCommit: entry.latestCommitSha,
					context: {
						resourceKind: "skill",
						proposalType,
						targetId,
						title: key,
						sourceRepo: skillInfo.repo,
						license: "按原仓库许可",
						itemCountSummary: "独立 GitHub 技能更新",
						runtimeBadge: "原子升级 + 安全扫描",
						runtimeReady: true,
						securityBadge: "上游缓存已校验",
						diffSummary,
					},
				},
			};
		}
	}
	return reject(`Unknown or non-updatable target: ${key}`);
}

function resolveDedupTarget(
	agentDir: string,
	proposalType: ResourceProposalType,
	targetId: string,
): WhitelistResult {
	if (proposalType !== "dedup_archive") return reject("Dedup target requires dedup_archive proposalType");
	const key = targetId.slice("dedup:".length);
	if (key.startsWith("protected:") || key.startsWith("symlink:"))
		return reject(`Protected target refused: ${key}`);
	const report = auditRedundancy(agentDir);
	if (report.protectedItems.some((p) => p.id === key || p.name === key || p.relativePath === key)) {
		return reject(`Refused protected user/symlink item: ${key}`);
	}
	const item = report.archivableItems.find((a) => a.id === key || a.relativePath === key || a.name === key);
	if (!item?.archivable || !item.relativePath)
		return reject(`Target is not a verified redundant item: ${key}`);
	const diskSt = lstatSync(join(agentDir, "skills", item.relativePath), { throwIfNoEntry: false });
	if (!diskSt || diskSt.isSymbolicLink() || !diskSt.isDirectory()) {
		return reject(`Refused symlink or missing directory for dedup target: ${key}`);
	}
	return {
		ok: true,
		target: {
			kind: "dedup",
			targetId,
			proposalType,
			item,
			context: buildDedupContext(targetId, item),
		},
	};
}

/** Strict controlled whitelist validator for `capability_acquire({ action: "propose" })`. */
export function resolveTrustedProposalTarget(
	agentDir: string,
	cwd: string,
	proposalType: ResourceProposalType,
	rawTargetId: string,
): WhitelistResult {
	if (typeof rawTargetId !== "string" || hasInvalidSyntax(rawTargetId)) {
		return reject(`Rejected untrusted proposal targetId: ${String(rawTargetId).slice(0, 80)}`);
	}
	if (rawTargetId.startsWith("pack:builtin:")) return resolvePackTarget(agentDir, proposalType, rawTargetId);
	if (rawTargetId.startsWith("skill:")) return resolveSkillTarget(proposalType, rawTargetId);
	if (rawTargetId.startsWith("mcp:biocontext:")) return resolveMcpTarget(agentDir, proposalType, rawTargetId);
	if (rawTargetId.startsWith("update:")) return resolveUpdateTarget(agentDir, cwd, proposalType, rawTargetId);
	if (rawTargetId.startsWith("dedup:")) return resolveDedupTarget(agentDir, proposalType, rawTargetId);
	return reject(`Unsupported proposal targetId prefix: ${rawTargetId}`);
}
