import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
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
			readonly canonicalKey: string;
			readonly proposalType: "install_missing" | "enable_existing";
			readonly pack: SciencePackDefinition;
			readonly installedRecord?: InstalledPluginRecord;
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
}

const UNSAFE_TARGET_RE =
	/(?:https?:\/\/|git\+|ssh:\/\/|file:\/\/|ftp:\/\/|data:|javascript:|\.\.|\\|%[0-9a-f]{2}|[;|&$`<>'"!?*\s])/iu;
const ALLOWED_ASCII_TARGET_RE = /^[a-zA-Z0-9._:/-]+$/u;
const HEX_SHA_40_RE = /^[0-9a-f]{40}$/iu;

const reject = (error: string): WhitelistResult => ({ ok: false, code: "UNTRUSTED_PROPOSAL_TARGET", error });

function hasInvalidSyntax(raw: string): boolean {
	if (!raw || raw.length > 200 || !ALLOWED_ASCII_TARGET_RE.test(raw)) return true;
	if (hasControlChar(raw, { includeLineSeparators: true }) || UNSAFE_TARGET_RE.test(raw)) return true;
	if (isBlockedConnectorVendor([raw])) return true;
	return raw
		.split(/[:/]/u)
		.some((s) => !s || s === "." || s === ".." || s.startsWith("-") || isPrototypeKey(s.toLowerCase()));
}

function isSafeRealDirUnder(skillsRoot: string, relPath: string): boolean {
	const rootAbs = resolve(skillsRoot);
	const rootSt = lstatSync(rootAbs, { throwIfNoEntry: false });
	if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return false;
	let realRoot: string;
	try {
		realRoot = (realpathSync.native ?? realpathSync)(rootAbs);
	} catch {
		return false;
	}
	const parts = relPath.split("/").filter(Boolean);
	if (parts.length === 0) return false;
	let cursor = rootAbs;
	for (const part of parts) {
		if (part === "." || part === ".." || isPrototypeKey(part.toLowerCase())) return false;
		cursor = join(cursor, part);
		const st = lstatSync(cursor, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
	}
	try {
		const realTarget = (realpathSync.native ?? realpathSync)(cursor);
		const expected = join(realRoot, ...parts);
		const rel = relative(realRoot, realTarget);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
		return process.platform === "win32"
			? realTarget.toLowerCase() === expected.toLowerCase()
			: realTarget === expected;
	} catch {
		return false;
	}
}

function resolvePackTarget(
	agentDir: string,
	proposalType: ResourceProposalType,
	targetId: string,
): WhitelistResult {
	if (proposalType !== "install_missing" && proposalType !== "enable_existing") {
		return reject(`Proposal type "${proposalType}" is incompatible with builtin pack target`);
	}
	const rawPackId = targetId.slice("pack:builtin:".length).toLowerCase();
	const pack = getSciencePack(rawPackId);
	if (!pack || pack.packId !== rawPackId) return reject(`Unknown builtin science pack: ${rawPackId}`);
	const canonicalId = `pack:builtin:${pack.packId}`;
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
			targetId: canonicalId,
			canonicalKey: canonicalId.toLowerCase(),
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
	const canonicalId = `mcp:biocontext:${item.id}`;
	return {
		ok: true,
		target: {
			kind: "mcp",
			targetId: canonicalId,
			canonicalKey: canonicalId.toLowerCase(),
			proposalType,
			item,
			context: buildMcpContext(item, proposalType, probeLocalRuntimes()),
		},
	};
}

function resolvePluginUpdate(
	agentDir: string,
	key: string,
	cache: ReturnType<typeof loadUpstreamCache>,
): WhitelistResult | null {
	const rec = new PluginRegistryStore(agentDir)
		.read()
		.plugins.find(
			(p) =>
				p.installId.toLowerCase() === key.toLowerCase() || p.pluginKey.toLowerCase() === key.toLowerCase(),
		);
	if (!rec) return null;
	const up = resolvePluginUpstreamKey(rec);
	const entry = up && Object.hasOwn(cache, up.key) ? cache[up.key] : undefined;
	const latest = entry?.latestCommitSha?.trim().toLowerCase() ?? "";
	if (!up || !HEX_SHA_40_RE.test(latest) || isBlockedConnectorVendor([up.repo, rec.sourceKey, rec.pluginKey]))
		return reject(`No verified upstream update cached for ${key}`);
	if (up.current && latest.startsWith(up.current.toLowerCase()))
		return reject(`Plugin "${rec.installId}" is already up to date`);
	const canonicalId = `update:${rec.installId}`;
	const diffSummary = `${up.current?.slice(0, 8) ?? "unknown"} → ${latest.slice(0, 8)}${entry?.commitMessage ? ` · ${entry.commitMessage}` : ""}`;
	return {
		ok: true,
		target: {
			kind: "update_plugin",
			targetId: canonicalId,
			canonicalKey: `update:plugin:${rec.installId.toLowerCase()}`,
			proposalType: "update_upstream",
			record: rec,
			latestCommit: latest,
			context: buildUpdatePluginContext(canonicalId, rec, up.repo, diffSummary),
		},
	};
}

function resolveUpdateTarget(
	agentDir: string,
	cwd: string,
	proposalType: ResourceProposalType,
	targetId: string,
	projectTrusted: boolean,
): WhitelistResult {
	if (proposalType !== "update_upstream")
		return reject("Update target requires update_upstream proposalType");
	const key = targetId.slice("update:".length);
	const cache = loadUpstreamCache(agentDir);
	const pluginRes = resolvePluginUpdate(agentDir, key, cache);
	if (pluginRes) return pluginRes;
	const skillInfo = isValidSkillSlug(key)
		? scanInstalledSkillsSync(agentDir, cwd, projectTrusted).get(key.toLowerCase())
		: undefined;
	if (!skillInfo?.repo || isBlockedConnectorVendor([skillInfo.repo, skillInfo.slug])) {
		return reject(`Unknown or non-updatable target: ${key}`);
	}
	const [owner, repoName] = skillInfo.repo.split("/");
	const uKey = owner && repoName ? makeUpstreamKey(owner, repoName, skillInfo.ref ?? "HEAD") : "";
	const entry = uKey && Object.hasOwn(cache, uKey) ? cache[uKey] : undefined;
	const latest = entry?.latestCommitSha?.trim().toLowerCase() ?? "";
	if (
		!HEX_SHA_40_RE.test(latest) ||
		(skillInfo.commitSha && latest.startsWith(skillInfo.commitSha.toLowerCase()))
	) {
		return reject(`Unknown or non-updatable target: ${key}`);
	}
	const canonicalId = `update:${skillInfo.slug}`;
	return {
		ok: true,
		target: {
			kind: "update_skill",
			targetId: canonicalId,
			canonicalKey: `update:skill:${skillInfo.slug.toLowerCase()}`,
			proposalType,
			slug: skillInfo.slug,
			repo: skillInfo.repo,
			latestCommit: latest,
			context: {
				resourceKind: "skill",
				proposalType,
				targetId: canonicalId,
				title: skillInfo.slug,
				sourceRepo: skillInfo.repo,
				license: "按原仓库许可",
				itemCountSummary: "独立 GitHub 技能更新",
				runtimeBadge: "原子升级 + 安全扫描",
				runtimeReady: true,
				securityBadge: "上游缓存已校验",
				diffSummary: `${skillInfo.commitSha?.slice(0, 8) ?? "unknown"} → ${latest.slice(0, 8)}`,
			},
		},
	};
}

function resolveDedupTarget(
	agentDir: string,
	proposalType: ResourceProposalType,
	targetId: string,
): WhitelistResult {
	if (proposalType !== "dedup_archive") return reject("Dedup target requires dedup_archive proposalType");
	const key = targetId.slice("dedup:".length);
	const keyLower = key.toLowerCase();
	if (keyLower.startsWith("protected:") || keyLower.startsWith("symlink:"))
		return reject(`Protected target refused: ${key}`);
	const report = auditRedundancy(agentDir);
	if (
		report.protectedItems.some(
			(p) =>
				p.id.toLowerCase() === keyLower ||
				p.name.toLowerCase() === keyLower ||
				p.relativePath?.toLowerCase() === keyLower,
		)
	) {
		return reject(`Refused protected user/symlink item: ${key}`);
	}
	const item = report.archivableItems.find(
		(a) =>
			a.id.toLowerCase() === keyLower ||
			a.relativePath?.toLowerCase() === keyLower ||
			a.name.toLowerCase() === keyLower,
	);
	if (!item?.archivable || !item.relativePath)
		return reject(`Target is not a verified redundant item: ${key}`);
	if (!isSafeRealDirUnder(join(agentDir, "skills"), item.relativePath)) {
		return reject(`Refused symlink or escaped directory for dedup target: ${key}`);
	}
	const canonicalId = `dedup:${item.id}`;
	return {
		ok: true,
		target: {
			kind: "dedup",
			targetId: canonicalId,
			canonicalKey: canonicalId.toLowerCase(),
			proposalType,
			item,
			context: buildDedupContext(canonicalId, item),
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
	if (rawTargetId.startsWith("pack:builtin:")) return resolvePackTarget(agentDir, proposalType, rawTargetId);
	if (rawTargetId.startsWith("skill:")) return resolveSkillTarget(proposalType, rawTargetId);
	if (rawTargetId.startsWith("mcp:biocontext:")) return resolveMcpTarget(agentDir, proposalType, rawTargetId);
	if (rawTargetId.startsWith("update:")) {
		return resolveUpdateTarget(agentDir, cwd, proposalType, rawTargetId, options.projectTrusted === true);
	}
	if (rawTargetId.startsWith("dedup:")) return resolveDedupTarget(agentDir, proposalType, rawTargetId);
	return reject(`Unsupported proposal targetId prefix: ${rawTargetId}`);
}
