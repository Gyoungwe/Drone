import { existsSync, lstatSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
	type NshHostContext,
	NshHostError,
	type RemoteSkillCatalogItem,
	type SkillCatalogBrowseParams,
	type SkillCatalogBrowseResult,
	type SkillCatalogSourceInfo,
} from "../types";
import { isWithinDirectory } from "./settings-guards";
import {
	dedupeCatalogItems,
	getOfflineCuratedItems,
	makeCatalogItem,
	PRESET_SKILL_CATALOG_SOURCES,
	type RawCatalogItem,
	resolveSourceInfo,
	resolveUniqueSlug,
	SAFE_GITHUB_REPO_RE,
} from "./skills-catalog-data";
import {
	assertSafeHttpsUrl,
	fetchSafeHttpsBuffer,
	isSafeGitRef,
	MAX_REMOTE_API_BYTES,
	type SafeFetchOptions,
	safeJsonParse,
} from "./skills-fetch";
import { assertSafeBundleRelativePath, isExecutableScriptPath, isValidSkillSlug } from "./skills-security";
import { isHostedClaudeMcpReference, searchSkillsSh } from "./skills-sh-search";

export { PRESET_SKILL_CATALOG_SOURCES } from "./skills-catalog-data";

const CACHE_TTL_MS = 5 * 60 * 1000;
const FALLBACK_WARNING = "GitHub API 暂不可用或触发限流，已展示离线精选推荐";
const TRUNCATED_WARNING =
	"仓库目录树过大触发 GitHub 截断（truncated），当前仅展示部分技能，可通过自定义仓库精确安装";
const PI_PACKAGES_MIGRATED_WARNING = "Pi 扩展包已迁移至资源库「拓展」货架管理";
const SAFE_CATEGORY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SKIP_TREE_DIRS = new Set(["node_modules", "__pycache__", "vendor", "dist", "build", ".git", ".github"]);

interface CacheEntry {
	readonly items: readonly RawCatalogItem[];
	readonly warning?: string | null;
	readonly expiresAt: number;
}

type GitTreeEntry = { path?: string; type?: string; mode?: string };

function normalizeRootPrefix(raw?: string): string {
	const cleaned = raw?.trim().replace(/^\.\//u, "").replace(/^\/+/u, "").replace(/\/+$/u, "") ?? "";
	if (!cleaned) return "";
	return `${assertSafeBundleRelativePath(cleaned)}/`;
}

function isSafeTreeCategory(segment: string): boolean {
	return (
		SAFE_CATEGORY_RE.test(segment) && !segment.includes("..") && !SKIP_TREE_DIRS.has(segment.toLowerCase())
	);
}

type TreeSkillDir = { slug: string; subdirPath: string; category: string | null; hasScripts: boolean };

function collectTreeSkillDirs(tree: ReadonlyArray<GitTreeEntry>, prefix: string): Map<string, TreeSkillDir> {
	const dirs = new Map<string, TreeSkillDir>();
	for (const item of tree) {
		if (item.type !== "blob" || item.mode === "120000" || !item.path) continue;
		if (prefix && !item.path.startsWith(prefix)) continue;
		const parts = (prefix ? item.path.slice(prefix.length) : item.path).split("/");
		if (parts.length === 2 && parts[1] === "SKILL.md" && parts[0]) {
			const slug = parts[0];
			if (!isValidSkillSlug(slug) || SKIP_TREE_DIRS.has(slug.toLowerCase())) continue;
			dirs.set(slug, { slug, subdirPath: `${prefix}${slug}`, category: null, hasScripts: false });
		} else if (parts.length === 3 && parts[2] === "SKILL.md" && parts[0] && parts[1]) {
			const [category, slug] = [parts[0], parts[1]];
			if (!isSafeTreeCategory(category) || !isValidSkillSlug(slug) || SKIP_TREE_DIRS.has(slug.toLowerCase()))
				continue;
			dirs.set(`${category}/${slug}`, {
				slug,
				subdirPath: `${prefix}${category}/${slug}`,
				category,
				hasScripts: false,
			});
		}
	}
	for (const item of tree) {
		if (item.type !== "blob" || item.mode === "120000" || !item.path) continue;
		if (prefix && !item.path.startsWith(prefix)) continue;
		const parts = (prefix ? item.path.slice(prefix.length) : item.path).split("/");
		if (parts.length >= 2 && parts[0]) {
			const d1 = dirs.get(parts[0]);
			if (d1 && isExecutableScriptPath(parts.slice(1).join("/"))) d1.hasScripts = true;
		}
		if (parts.length >= 3 && parts[0] && parts[1]) {
			const d2 = dirs.get(`${parts[0]}/${parts[1]}`);
			if (d2 && isExecutableScriptPath(parts.slice(2).join("/"))) d2.hasScripts = true;
		}
	}
	return dirs;
}

function parseGitHubTreeItems(
	tree: ReadonlyArray<GitTreeEntry>,
	source: SkillCatalogSourceInfo,
	commitSha: string | null,
	rootPrefixOverride?: string,
): RawCatalogItem[] {
	const explicitPrefix = normalizeRootPrefix(rootPrefixOverride ?? source.rootPrefix);
	const useSkillsPrefix =
		!explicitPrefix &&
		tree.some((e) => e.type === "blob" && /^skills\/[^/]+\/SKILL\.md$/u.test(e.path ?? ""));
	const prefix = explicitPrefix || (useSkillsPrefix ? "skills/" : "");
	const dirs = collectTreeSkillDirs(tree, prefix);
	const usedSlugs = new Set<string>();
	return dedupeCatalogItems(
		[...dirs.entries()]
			.sort(
				([a, ai], [b, bi]) =>
					Number(Boolean(ai.category)) - Number(Boolean(bi.category)) || a.localeCompare(b),
			)
			.map(([, info]) => {
				const slug = resolveUniqueSlug(info.slug, info.category, usedSlugs);
				return makeCatalogItem({
					sourceId: source.id,
					sourceRepo: source.repo,
					slug,
					name: info.category ? `${info.category}/${info.slug}` : slug,
					description: `${source.label} · ${info.category ? `${info.category}/${info.slug}` : slug}`,
					subdirPath: info.subdirPath,
					license: source.license,
					tags: info.category ? [source.id, info.category] : [source.id],
					hasScripts: info.hasScripts,
					commitSha,
				});
			}),
	);
}

function resolveMarketplaceSource(rawSource: unknown, fallbackRepo: string) {
	let repo = fallbackRepo;
	let ref = "main";
	let commitSha: string | null = null;
	let baseSubdir = "";
	const cleanRel = (raw: string) => {
		const trimmed = raw.trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
		return trimmed && trimmed !== "." ? assertSafeBundleRelativePath(trimmed) : "";
	};
	if (typeof rawSource === "string") {
		baseSubdir = cleanRel(rawSource);
	} else if (rawSource && typeof rawSource === "object" && !Array.isArray(rawSource)) {
		const s = rawSource as Record<string, unknown>;
		if (typeof s.url === "string") {
			const u = assertSafeHttpsUrl(s.url);
			const m = /^\/([^/]+)\/([^/]+)/u.exec(u.pathname);
			const candidate = m?.[1] && m[2] ? `${m[1]}/${m[2].replace(/\.git$/u, "")}` : "";
			if (
				u.hostname.toLowerCase() === "github.com" &&
				SAFE_GITHUB_REPO_RE.test(candidate) &&
				!candidate.includes("..")
			) {
				repo = candidate;
			}
		} else if (typeof s.repo === "string" && SAFE_GITHUB_REPO_RE.test(s.repo) && !s.repo.includes("..")) {
			repo = s.repo;
		}
		if (typeof s.ref === "string" && s.ref.trim()) {
			if (!isSafeGitRef(s.ref.trim()))
				throw new NshHostError("INVALID_MANIFEST", "Unsafe git ref in marketplace");
			ref = s.ref.trim();
		}
		if (typeof s.sha === "string" && /^[0-9a-f]{7,40}$/iu.test(s.sha)) commitSha = s.sha.toLowerCase();
		if (typeof s.path === "string" && s.path.trim()) baseSubdir = cleanRel(s.path);
	}
	return { repo, ref, commitSha, baseSubdir };
}

function parseMarketplaceItems(
	rawText: string,
	source: SkillCatalogSourceInfo,
): { items: RawCatalogItem[]; fallbackPrefixes: string[] } {
	const parsed = safeJsonParse<unknown>(rawText);
	if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { plugins?: unknown }).plugins)) {
		throw new NshHostError("INVALID_MANIFEST", "Invalid .claude-plugin/marketplace.json");
	}
	const out: RawCatalogItem[] = [];
	const fallbackPrefixes: string[] = [];
	for (const item of (parsed as { plugins: unknown[] }).plugins.slice(0, 1024)) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		if (isHostedClaudeMcpReference(rec.source)) continue;
		const pluginName = typeof rec.name === "string" ? rec.name.trim() : "";
		if (!pluginName || pluginName.includes("..")) continue;
		const desc = typeof rec.description === "string" ? rec.description.trim() : "";
		const license =
			typeof rec.license === "string" && rec.license.trim() ? rec.license.trim() : source.license;
		const category = typeof rec.category === "string" && rec.category.trim() ? [rec.category.trim()] : [];
		let src: ReturnType<typeof resolveMarketplaceSource>;
		try {
			src = resolveMarketplaceSource(rec.source, source.repo);
		} catch {
			continue;
		}
		const rawSkills = Array.isArray(rec.skills)
			? rec.skills
			: typeof rec.skills === "string"
				? [rec.skills]
				: [];
		if (rawSkills.length === 0 && src.repo === source.repo && src.baseSubdir) {
			fallbackPrefixes.push(`${src.baseSubdir}/skills/`);
			continue;
		}
		for (const rawSkill of rawSkills) {
			if (typeof rawSkill !== "string" || isHostedClaudeMcpReference(rawSkill)) continue;
			let rel: string;
			try {
				const cleaned = rawSkill.trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
				rel = cleaned && cleaned !== "." ? assertSafeBundleRelativePath(cleaned) : "";
			} catch {
				continue;
			}
			const subdirPath = [src.baseSubdir, rel].filter(Boolean).join("/") || ".";
			const rawSlug = (rel.split("/").at(-1) || pluginName).toLowerCase().replaceAll(/[^a-z0-9._-]+/gu, "-");
			const slug = isValidSkillSlug(rawSlug) ? rawSlug : "skill";
			out.push(
				makeCatalogItem({
					sourceId: source.id,
					sourceRepo: src.repo,
					slug,
					name: `${pluginName}/${slug}`,
					description: desc || `${pluginName} skill`,
					subdirPath,
					license,
					tags: ["claude-marketplace", ...category],
					hasScripts: false,
					ref: src.ref,
					commitSha: src.commitSha,
				}),
			);
		}
	}
	return { items: out, fallbackPrefixes };
}

async function fetchGitHubTreePayload(repo: string, fetchOpts: SafeFetchOptions) {
	const url = `https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`;
	const { buffer } = await fetchSafeHttpsBuffer(url, {
		...fetchOpts,
		maxBytes: MAX_REMOTE_API_BYTES,
		accept: "application/vnd.github+json",
	});
	const payload = safeJsonParse<{ sha?: string; truncated?: boolean; tree?: GitTreeEntry[] }>(
		buffer.toString("utf8"),
	);
	if (!Array.isArray(payload.tree))
		throw new NshHostError("INVALID_RESPONSE", "Invalid GitHub tree response");
	return {
		tree: payload.tree,
		sha: typeof payload.sha === "string" ? payload.sha : null,
		warning: payload.truncated === true ? TRUNCATED_WARNING : null,
	};
}

async function fetchSourceItems(
	source: SkillCatalogSourceInfo,
	query: string,
	fetchOpts: SafeFetchOptions,
): Promise<{ items: RawCatalogItem[]; warning: string | null }> {
	if (source.kind === "skills-sh") {
		return { items: await searchSkillsSh(query, 25, fetchOpts), warning: null };
	}
	if (source.kind === "agentskills") {
		const { tree, sha, warning } = await fetchGitHubTreePayload(source.repo, fetchOpts);
		return { items: parseGitHubTreeItems(tree, source, sha), warning };
	}
	if (source.kind === "claude-marketplace") {
		const url = `https://raw.githubusercontent.com/${source.repo}/main/.claude-plugin/marketplace.json`;
		const { buffer } = await fetchSafeHttpsBuffer(url, { ...fetchOpts, maxBytes: MAX_REMOTE_API_BYTES });
		const { items, fallbackPrefixes } = parseMarketplaceItems(buffer.toString("utf8"), source);
		if (fallbackPrefixes.length === 0) return { items: dedupeCatalogItems(items), warning: null };
		const { tree, sha, warning } = await fetchGitHubTreePayload(source.repo, fetchOpts);
		const scanned = fallbackPrefixes.flatMap((prefix) => parseGitHubTreeItems(tree, source, sha, prefix));
		return { items: dedupeCatalogItems([...items, ...scanned]), warning };
	}
	return { items: [], warning: PI_PACKAGES_MIGRATED_WARNING };
}

async function scanInstalledScopes(ctx: NshHostContext): Promise<Map<string, "global" | "project">> {
	const map = new Map<string, "global" | "project">();
	const globalSkillsDir = join(ctx.agentDir, "skills");
	const projectSkillsDir = join(ctx.defaultCwd, ".pi", "skills");
	for (const [dir, scope] of [
		[globalSkillsDir, "global"],
		[projectSkillsDir, "project"],
	] as const) {
		if (!existsSync(dir) || lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const st = lstatSync(join(dir, entry.name, "SKILL.md"), { throwIfNoEntry: false });
			if (st?.isFile()) map.set(entry.name.toLowerCase(), scope);
		}
	}
	const loaded =
		(await ctx.backend.sessions?.listSlashCommandsForCwd?.(ctx.defaultCwd).catch(() => [])) ?? [];
	for (const cmd of loaded) {
		const s = cmd.skill;
		if (!s?.name) continue;
		const scope: "global" | "project" =
			s.scope === "project" || (typeof s.path === "string" && isWithinDirectory(s.path, projectSkillsDir))
				? "project"
				: "global";
		if (!map.has(s.name.toLowerCase())) map.set(s.name.toLowerCase(), scope);
	}
	return map;
}

export function createSkillCatalogBrowser(ctx: NshHostContext, fetchOpts: SafeFetchOptions = {}) {
	const cache = new Map<string, CacheEntry>();
	return async function browseSkillCatalog(rawParams?: unknown): Promise<SkillCatalogBrowseResult> {
		if (
			rawParams !== undefined &&
			rawParams !== null &&
			(typeof rawParams !== "object" || Array.isArray(rawParams))
		) {
			throw new NshHostError("INVALID_ARGS", "Expected optional browse params object");
		}
		const params = (rawParams ?? {}) as SkillCatalogBrowseParams;
		const source = resolveSourceInfo(typeof params.source === "string" ? params.source : undefined);
		const q = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
		const cacheKey =
			source.id === "custom"
				? `custom:${source.repo}`
				: source.kind === "skills-sh"
					? `skills-sh:${q}`
					: source.id;
		const now = Date.now();
		let cachedEntry = !params.refresh ? cache.get(cacheKey) : undefined;
		let cached = false;
		if (cachedEntry && cachedEntry.expiresAt > now) {
			cached = true;
		} else {
			try {
				const fetched = await fetchSourceItems(source, q, fetchOpts);
				cachedEntry = { items: fetched.items, warning: fetched.warning, expiresAt: now + CACHE_TTL_MS };
				cache.set(cacheKey, cachedEntry);
			} catch {
				cachedEntry = {
					items: getOfflineCuratedItems(source),
					warning: FALLBACK_WARNING,
					expiresAt: now + 60_000,
				};
			}
		}
		const installed = await scanInstalledScopes(ctx);
		const items: RemoteSkillCatalogItem[] = cachedEntry.items
			.filter((item) => {
				if (!q || source.kind === "skills-sh") return true;
				return [item.slug, item.name, item.description, item.sourceRepo, ...item.tags].some((f) =>
					f.toLowerCase().includes(q),
				);
			})
			.map((item) => {
				const scope = installed.get(item.slug.toLowerCase()) ?? null;
				return { ...item, installed: scope !== null, installedScope: scope };
			});
		return {
			sources: PRESET_SKILL_CATALOG_SOURCES,
			activeSource: source.id === "custom" ? source.repo : source.id,
			items,
			totalCount: items.length,
			cached,
			warning: cachedEntry.warning ?? null,
		};
	};
}
