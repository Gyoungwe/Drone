import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	PermissionResourceProposalContext,
	ResourceProposalType,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	BIOCONTEXT_OFFLINE_TOP_12,
	type CachedBioContextItem,
} from "../nsh-host/handlers/biocontext-classifier";
import { auditBioContextStdioConfig } from "../nsh-host/handlers/biocontext-stdio-audit";
import { isBlockedConnectorVendor } from "../nsh-host/handlers/connectors-registry-parsers";
import { validateHttpsUrl } from "../nsh-host/handlers/mcp-validation";
import { PRESET_SKILL_CATALOG_SOURCES, type RawCatalogItem } from "../nsh-host/handlers/skills-catalog-data";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { DRONE_SOURCE_LOCK_FILENAME } from "../nsh-host/handlers/skills-security";
import type { BioContextRuntimeAvailability, SkillCatalogSourceInfo } from "../nsh-host/types";
import { droneDir } from "../storage/drone-dir";
import type { RedundancyAuditItem } from "./redundancy-auditor";
import type { InstalledPluginRecord } from "./registry";
import { describePackEffectiveSource } from "./science-bundled-source";
import {
	SCIENCE_SKILLS_BASELINE_COMMIT,
	SCIENCE_SKILLS_DEFAULT_REF,
	SCIENCE_SKILLS_REPO,
	type SciencePackDefinition,
} from "./science-packs";
import { makeUpstreamKey, resolveUpstreamCachePath, type UpstreamCheckCacheEntry } from "./upstream-tracker";

export const PRIMARY_SKILL_SOURCES = PRESET_SKILL_CATALOG_SOURCES.filter((s) => s.tier === "primary");
export const PRIMARY_SOURCE_MAP = new Map<string, SkillCatalogSourceInfo>(
	PRIMARY_SKILL_SOURCES.map((s) => [s.id, s]),
);

export function readSafeJsonSync<T>(filePath: string, maxBytes = 4 * 1024 * 1024): T | null {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > maxBytes) return null;
	try {
		return safeJsonParse<T>(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}

function isAuditedBioContextItem(item: CachedBioContextItem): boolean {
	if (item.installability !== "installable") return false;
	if (
		isBlockedConnectorVendor([
			item.id,
			item.name,
			item.serverName,
			item.homepage,
			item.codeRepository,
			item.url,
		])
	) {
		return false;
	}
	if (item.transport === "streamable-http") {
		if (!item.url) return false;
		try {
			validateHttpsUrl(item.url, { allowLoopback: false });
			return true;
		} catch {
			return false;
		}
	}
	return Boolean(item.command) && auditBioContextStdioConfig(item.command ?? "", item.args ?? []).ok;
}

export function loadAuditedBioContextItems(agentDir: string): readonly CachedBioContextItem[] {
	const cachePath = join(droneDir(agentDir), "cache", "biocontext-catalog.json");
	const cached = readSafeJsonSync<{ version?: number; items?: CachedBioContextItem[] }>(cachePath);
	const raw =
		cached?.version === 1 && Array.isArray(cached.items) && cached.items.length > 0
			? cached.items
			: BIOCONTEXT_OFFLINE_TOP_12;
	return raw.filter(isAuditedBioContextItem);
}

export function loadUpstreamCache(agentDir: string): Readonly<Record<string, UpstreamCheckCacheEntry>> {
	const parsed = readSafeJsonSync<{
		schemaVersion?: number;
		entries?: Record<string, UpstreamCheckCacheEntry>;
	}>(resolveUpstreamCachePath(agentDir));
	return parsed?.schemaVersion === 1 && parsed.entries && typeof parsed.entries === "object"
		? parsed.entries
		: {};
}

const SAFE_OWNER_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u;

function sanitizeRepoSlug(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	const match = SAFE_OWNER_REPO_RE.exec(trimmed);
	if (!match) return undefined;
	const [, owner = "", repo = ""] = match;
	if (owner === "." || owner === ".." || repo === "." || repo === "..") return undefined;
	if (owner.includes("..") || repo.includes("..")) return undefined;
	return `${owner}/${repo}`;
}

export function scanInstalledSkillsSync(
	agentDir: string,
	cwd: string,
	includeProject = false,
): Map<string, { slug: string; repo?: string; commitSha?: string; ref?: string }> {
	const out = new Map<string, { slug: string; repo?: string; commitSha?: string; ref?: string }>();
	const roots = includeProject
		? [join(agentDir, "skills"), join(cwd, ".pi", "skills")]
		: [join(agentDir, "skills")];
	for (const dir of roots) {
		const st = lstatSync(dir, { throwIfNoEntry: false });
		if (!st?.isDirectory() || st.isSymbolicLink()) continue;
		for (const name of readdirSync(dir)) {
			const sub = join(dir, name);
			const sst = lstatSync(sub, { throwIfNoEntry: false });
			if (!sst?.isDirectory() || sst.isSymbolicLink()) continue;
			const mdSt = lstatSync(join(sub, "SKILL.md"), { throwIfNoEntry: false });
			if (!mdSt?.isFile() || mdSt.isSymbolicLink()) continue;
			const lock = readSafeJsonSync<{ sourceRepo?: string; commitSha?: string; ref?: string }>(
				join(sub, DRONE_SOURCE_LOCK_FILENAME),
				64 * 1024,
			);
			out.set(name.toLowerCase(), {
				slug: name,
				repo: sanitizeRepoSlug(lock?.sourceRepo),
				commitSha: typeof lock?.commitSha === "string" ? lock.commitSha.trim() : undefined,
				ref: typeof lock?.ref === "string" ? lock.ref.trim() : undefined,
			});
		}
	}
	return out;
}

export function resolvePluginUpstreamKey(
	rec: InstalledPluginRecord,
): { key: string; repo: string; current: string | null } | null {
	if (rec.sourceKind === "local_dir") return null;
	if (rec.sourceKind === "builtin_pack") {
		const repo = rec.upstream?.repo ?? SCIENCE_SKILLS_REPO;
		const [owner, name] = repo.split("/");
		if (!owner || !name) return null;
		const ref = rec.upstream?.ref ?? SCIENCE_SKILLS_DEFAULT_REF;
		return {
			key: makeUpstreamKey(owner, name, ref),
			repo,
			current: rec.upstream?.commitSha ?? SCIENCE_SKILLS_BASELINE_COMMIT,
		};
	}
	const repo =
		rec.upstream?.repo ??
		(rec.sourceKey.startsWith("github:") ? rec.sourceKey.slice(7).split("/").slice(0, 2).join("/") : "");
	const [owner, name] = repo.split("/");
	if (!owner || !name) return null;
	return {
		key: makeUpstreamKey(owner, name, rec.upstream?.ref ?? "HEAD"),
		repo,
		current: rec.upstream?.commitSha ?? null,
	};
}

function runtimeForMcp(item: CachedBioContextItem, rt: BioContextRuntimeAvailability) {
	if (item.installMode === "cloud-https") return { badge: "云端直连 HTTPS", ready: true };
	const cmd = (item.command ?? "").toLowerCase();
	if (cmd === "uvx") return { badge: rt.uvx ? "本地 uvx（已就绪）" : "需安装 uvx", ready: rt.uvx };
	if (cmd === "uv") return { badge: rt.uv ? "本地 uv（已就绪）" : "需安装 uv", ready: rt.uv };
	if (cmd === "npx") return { badge: rt.npx ? "本地 npx（已就绪）" : "需安装 npx", ready: rt.npx };
	return { badge: `本地 ${cmd || "stdio"}`, ready: false };
}

export function normalizeProposalLicense(raw: string | undefined): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (!trimmed || /^(?:unknown|unspecified|none|n\/a)$/iu.test(trimmed)) return "待核验";
	return trimmed;
}

export function buildPackContext(
	pack: SciencePackDefinition,
	proposalType: "install_missing" | "enable_existing",
	rt: BioContextRuntimeAvailability,
	extra?: {
		readonly agentDir?: string;
		readonly localPluginRoots?: readonly string[];
		readonly currentlyDisabledGlobally?: boolean;
		readonly metadata?: Readonly<Record<string, string>>;
	},
): PermissionResourceProposalContext {
	const views = pack.views.length ? ` + ${pack.views.length} 视图` : "";
	const mcps = pack.mcpServers.length ? ` + ${pack.mcpServers.length} MCP` : "";
	const effective = describePackEffectiveSource(pack, extra?.localPluginRoots, {
		agentDir: extra?.agentDir,
	});
	return {
		resourceKind: "pack",
		proposalType,
		targetId: `pack:builtin:${pack.packId}`,
		title: pack.name[0],
		sourceRepo: effective.sourceRepo,
		sourceOrigin: effective.sourceOrigin,
		...(extra?.currentlyDisabledGlobally ? { currentlyDisabledGlobally: true } : {}),
		license: normalizeProposalLicense(pack.license),
		itemCountSummary: `含 ${pack.skills.length} 项技能${mcps}${views}`,
		runtimeBadge: rt.uv ? "uv（已就绪）" : "需安装 uv",
		runtimeReady: rt.uv,
		securityBadge: "内置科研包 · 安全校验通过",
		metadata: {
			sourceOrigin: effective.sourceOrigin,
			bundleSha256: effective.bundleSha256,
			upstreamCommit: SCIENCE_SKILLS_BASELINE_COMMIT,
			...(extra?.currentlyDisabledGlobally ? { currentlyDisabledGlobally: "true" } : {}),
			...(extra?.metadata ?? {}),
		},
	};
}

export function buildSkillContext(
	source: SkillCatalogSourceInfo,
	item: RawCatalogItem,
	rt: BioContextRuntimeAvailability,
): PermissionResourceProposalContext {
	return {
		resourceKind: "skill",
		proposalType: "install_missing",
		targetId: `skill:${source.id}:${item.slug}`,
		title: item.name || item.slug,
		sourceRepo: source.repo,
		license: normalizeProposalLicense(item.license || source.license),
		itemCountSummary: item.hasScripts ? "含可执行脚本（经安全扫描）" : "纯文档技能",
		runtimeBadge: item.hasScripts ? (rt.uv ? "uv（已就绪）" : "需安装 uv") : "零外部依赖",
		runtimeReady: !item.hasScripts || rt.uv,
		securityBadge: "冠军源白名单 · 安全通过",
	};
}

export function buildMcpContext(
	item: CachedBioContextItem,
	proposalType: "install_missing" | "enable_existing",
	rt: BioContextRuntimeAvailability,
	metadata?: Readonly<Record<string, string>>,
): PermissionResourceProposalContext {
	const runtime = runtimeForMcp(item, rt);
	return {
		resourceKind: "mcp",
		proposalType,
		targetId: `mcp:biocontext:${item.id}`,
		title: item.name,
		sourceRepo: item.codeRepository || item.homepage,
		license: normalizeProposalLicense(item.license),
		itemCountSummary: `BioContext MCP · 含 ${item.toolCount} 个工具（${item.defaultExposure}）`,
		runtimeBadge: runtime.badge,
		runtimeReady: runtime.ready,
		securityBadge: "BioContext 安全审计通过",
		...(metadata ? { metadata } : {}),
	};
}

export function buildUpdatePluginContext(
	targetId: string,
	rec: InstalledPluginRecord,
	repo: string,
	diffSummary: string,
): PermissionResourceProposalContext {
	return {
		resourceKind: "plugin",
		proposalType: "update_upstream",
		targetId,
		title: rec.manifest.name[0] ?? rec.pluginKey,
		sourceRepo: repo,
		license: normalizeProposalLicense(rec.manifest.license),
		itemCountSummary: `含 ${rec.manifest.skills.length} 项技能`,
		runtimeBadge: "原子升级 + 域名漂移保护",
		runtimeReady: true,
		securityBadge: "上游缓存已校验",
		diffSummary,
	};
}

export function buildLocalAgContext(
	targetId: string,
	info: {
		readonly pluginId: string;
		readonly displayName: string;
		readonly version: string;
		readonly license: string;
		readonly skillCount: number;
		readonly mcpCount: number;
		readonly effectiveConfigDigest: string;
	},
	rt: BioContextRuntimeAvailability,
): PermissionResourceProposalContext {
	const mcps = info.mcpCount ? ` + ${info.mcpCount} MCP` : "";
	return {
		resourceKind: "local_antigravity",
		proposalType: "install_missing",
		targetId,
		title: info.displayName,
		sourceRepo: `.gemini/config/plugins/${info.pluginId}`,
		sourceOrigin: "local_ag",
		license: normalizeProposalLicense(info.license),
		itemCountSummary: `含 ${info.skillCount} 项技能${mcps}（v${info.version}）`,
		runtimeBadge: rt.uv ? "uv（已就绪）" : "需安装 uv",
		runtimeReady: rt.uv,
		securityBadge: "本机 Antigravity · 安全快照同步",
		metadata: {
			sourceOrigin: "local_ag",
			version: info.version,
			effectiveConfigDigest: info.effectiveConfigDigest,
		},
	};
}

export function buildDedupContext(
	targetId: string,
	item: RedundancyAuditItem,
): PermissionResourceProposalContext {
	return {
		resourceKind: item.kind,
		proposalType: "dedup_archive" satisfies ResourceProposalType,
		targetId,
		title: item.name,
		sourceRepo: item.relativePath ?? item.id,
		license: "本地可撤销归档",
		itemCountSummary: `${item.fileCount} 个文件 · ${(item.sizeBytes / 1024).toFixed(1)} KiB`,
		runtimeBadge: "原子移动至归档目录（可一键恢复）",
		runtimeReady: true,
		securityBadge: "已确认非用户自建技能",
		...(item.authoritativeReplacement ? { diffSummary: `权威保留：${item.authoritativeReplacement}` } : {}),
		archiveTargets: [item.id],
	};
}
