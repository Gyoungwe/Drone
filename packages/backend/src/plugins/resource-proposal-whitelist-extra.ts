import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ResourceProposalType } from "@gyoungwe/drone-contracts/nsh-protocol";
import { isBlockedConnectorVendor } from "../nsh-host/handlers/connectors-registry-parsers";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { parseOwnerRepo } from "../nsh-host/handlers/skills-repo-update";
import { isValidSkillSlug } from "../nsh-host/handlers/skills-security";
import { isIsolatedCredentialSkill } from "./managed-env-hint";
import { auditRedundancy } from "./redundancy-auditor";
import { PluginRegistryStore } from "./registry";
import {
	buildDedupContext,
	buildUpdatePluginContext,
	loadUpstreamCache,
	resolvePluginUpstreamKey,
	scanInstalledSkillsSync,
} from "./resource-proposal-contexts";
import type { WhitelistResult } from "./resource-proposal-whitelist";
import { makeUpstreamKey } from "./upstream-tracker";

const HEX_SHA_40_RE = /^[0-9a-f]{40}$/iu;
const reject = (error: string): WhitelistResult => ({ ok: false, code: "UNTRUSTED_PROPOSAL_TARGET", error });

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

export function resolveUpdateTarget(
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

export function resolveDedupTarget(
	agentDir: string,
	proposalType: ResourceProposalType,
	targetId: string,
	cwd?: string,
): WhitelistResult {
	if (proposalType !== "dedup_archive") return reject("Dedup target requires dedup_archive proposalType");
	const key = targetId.slice("dedup:".length);
	const keyLower = key.toLowerCase();
	if (keyLower.startsWith("protected:") || keyLower.startsWith("symlink:"))
		return reject(`Protected target refused: ${key}`);
	const strippedLower = keyLower.replace(/^(?:skill|pack|mcp):/u, "");
	const report = auditRedundancy(agentDir, { ...(cwd ? { cwd } : {}) });
	if (
		report.protectedItems.some((p) => {
			const pPath = (p.relativePath || p.name).toLowerCase();
			return p.id.toLowerCase() === keyLower || pPath === keyLower || pPath === strippedLower;
		})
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
	const itemRel = item.relativePath.toLowerCase();
	if (
		report.protectedItems.some((p) => {
			const pRel = p.relativePath?.toLowerCase();
			if (!pRel) return false;
			if (pRel === itemRel || pRel.startsWith(`${itemRel}/`)) return true;
			return (p.kind !== "pack" || item.kind === "pack") && itemRel.startsWith(`${pRel}/`);
		})
	) {
		return reject(`Refused protected user/symlink item: ${key}`);
	}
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

function decodeSegmentUpToTwice(raw: string): readonly string[] | null {
	const variants: string[] = [raw];
	let cur = raw;
	for (let round = 0; round < 2; round += 1) {
		let next: string;
		try {
			next = decodeURIComponent(cur);
		} catch {
			return null;
		}
		if (next === cur) break;
		variants.push(next);
		cur = next;
	}
	return variants;
}

function hasIsolatedOrMalformedSegment(candidates: readonly string[]): "malformed" | "isolated" | null {
	for (const raw of candidates) {
		if (!raw) continue;
		const variants = decodeSegmentUpToTwice(raw);
		if (!variants) return "malformed";
		for (const variant of variants) {
			if (isIsolatedCredentialSkill(variant)) return "isolated";
			for (const sub of variant.split("/").filter(Boolean)) {
				if (isIsolatedCredentialSkill(sub)) return "isolated";
			}
		}
	}
	return null;
}

/**
 * Validates that a skill source URL or `owner/repo[@slug]` belongs to `trustedRepos` and never
 * targets an isolated `credentials` skill via query, fragment, single/double percent-encoding, or
 * malformed percent-encoding.
 */
export function validateWhitelistedSkillSource(
	source: string,
	trustedRepos: ReadonlySet<string>,
	slug?: string,
): string | null {
	const trimmed = source.trim();
	const isUrl = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(trimmed);
	const atIdx = isUrl ? -1 : trimmed.indexOf("@");
	const base = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
	const atSuffix = atIdx > 0 ? trimmed.slice(atIdx + 1).trim() : "";

	let parsedUrl: URL;
	try {
		parsedUrl = new URL(isUrl ? base : `https://github.com/${base.replace(/^\/+/u, "")}`);
	} catch {
		return `Invalid skill source URL: "${source}"`;
	}
	if (parsedUrl.protocol !== "https:" || parsedUrl.hostname.toLowerCase() !== "github.com") {
		return `Skill source "${source}" is not in the trusted catalog whitelist`;
	}
	if (parsedUrl.username || parsedUrl.password) {
		return `Skill source "${source}" is not in the trusted catalog whitelist`;
	}

	const segments = parsedUrl.pathname.split("/").filter(Boolean);
	const check = hasIsolatedOrMalformedSegment([slug ?? "", atSuffix, ...segments]);
	if (check === "malformed") {
		return `Skill source "${source}" contains malformed percent-encoding`;
	}
	if (check === "isolated") {
		return "Isolated credentials skill cannot be installed via capability_acquire";
	}
	const owner = segments[0] ? decodeSegmentUpToTwice(segments[0])?.at(-1) : undefined;
	const repo = segments[1] ? decodeSegmentUpToTwice(segments[1])?.at(-1) : undefined;
	const repoPart = owner && repo ? `${owner}/${repo.replace(/\.git$/iu, "")}` : "";
	const parsed = repoPart ? parseOwnerRepo(repoPart) : null;
	if (!parsed || !trustedRepos.has(parsed.normalized.toLowerCase())) {
		return `Skill source "${source}" is not in the trusted catalog whitelist`;
	}
	return null;
}
