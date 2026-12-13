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
	getOfflineCuratedItems,
	makeCatalogItem,
	PRESET_SKILL_CATALOG_SOURCES,
	type RawCatalogItem,
	SAFE_GITHUB_REPO_RE,
} from "./skills-catalog-data";
import {
	assertSafeHttpsUrl,
	fetchSafeHttpsBuffer,
	MAX_REMOTE_API_BYTES,
	type SafeFetchOptions,
} from "./skills-fetch";
import { assertSafeBundleRelativePath, isExecutableScriptPath, isValidSkillSlug } from "./skills-security";

export { PRESET_SKILL_CATALOG_SOURCES } from "./skills-catalog-data";

const CACHE_TTL_MS = 5 * 60 * 1000;
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FALLBACK_WARNING = "GitHub API 暂不可用或触发限流，已展示离线精选推荐";

interface CacheEntry {
	readonly items: readonly RawCatalogItem[];
	readonly warning?: string | null;
	readonly expiresAt: number;
}

function parseGitHubTreeItems(
	tree: ReadonlyArray<{ path?: string; type?: string; mode?: string }>,
	source: SkillCatalogSourceInfo,
	commitSha: string | null,
): RawCatalogItem[] {
	const usePrefix = tree.some((e) => e.type === "blob" && /^skills\/[^/]+\/SKILL\.md$/u.test(e.path ?? ""));
	const prefix = usePrefix ? "skills/" : "";
	const dirs = new Map<string, { subdirPath: string; hasSkillMd: boolean; hasScripts: boolean }>();
	for (const item of tree) {
		if (item.type !== "blob" || item.mode === "120000" || !item.path) continue;
		if (prefix && !item.path.startsWith(prefix)) continue;
		const parts = (prefix ? item.path.slice(prefix.length) : item.path).split("/");
		const slug = parts[0];
		if (!slug || !isValidSkillSlug(slug)) continue;
		const cur = dirs.get(slug) ?? { subdirPath: `${prefix}${slug}`, hasSkillMd: false, hasScripts: false };
		if (parts.length === 2 && parts[1] === "SKILL.md") cur.hasSkillMd = true;
		else if (parts.length >= 2 && isExecutableScriptPath(parts.slice(1).join("/"))) cur.hasScripts = true;
		dirs.set(slug, cur);
	}
	return [...dirs.entries()]
		.filter(([, info]) => info.hasSkillMd)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([slug, info]) =>
			makeCatalogItem({
				sourceId: source.id,
				sourceRepo: source.repo,
				slug,
				name: slug,
				description: `${source.label} · ${slug}`,
				subdirPath: info.subdirPath,
				license: source.license,
				tags: [source.id],
				hasScripts: info.hasScripts,
				commitSha,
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
			if (u.hostname.toLowerCase() === "github.com" && m?.[1] && m[2]) {
				repo = `${m[1]}/${m[2].replace(/\.git$/u, "")}`;
			}
		} else if (typeof s.repo === "string" && SAFE_GITHUB_REPO_RE.test(s.repo)) {
			repo = s.repo;
		}
		if (typeof s.ref === "string" && s.ref.trim()) ref = s.ref.trim();
		if (typeof s.sha === "string" && /^[0-9a-f]{7,40}$/iu.test(s.sha)) commitSha = s.sha.toLowerCase();
		if (typeof s.path === "string" && s.path.trim()) baseSubdir = cleanRel(s.path);
	}
	return { repo, ref, commitSha, baseSubdir };
}

function parseMarketplaceItems(rawText: string, source: SkillCatalogSourceInfo): RawCatalogItem[] {
	const parsed = JSON.parse(rawText, (k, v) => (UNSAFE_JSON_KEYS.has(k) ? undefined : v)) as unknown;
	if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { plugins?: unknown }).plugins)) {
		throw new NshHostError("INVALID_MANIFEST", "Invalid .claude-plugin/marketplace.json");
	}
	const out: RawCatalogItem[] = [];
	for (const item of (parsed as { plugins: unknown[] }).plugins.slice(0, 256)) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		const pluginName = typeof rec.name === "string" ? rec.name.trim() : "";
		if (!pluginName || pluginName.includes("..")) continue;
		const desc = typeof rec.description === "string" ? rec.description.trim() : "";
		const license =
			typeof rec.license === "string" && rec.license.trim() ? rec.license.trim() : source.license;
		const category = typeof rec.category === "string" && rec.category.trim() ? [rec.category.trim()] : [];
		const src = resolveMarketplaceSource(rec.source, source.repo);
		const rawSkills = Array.isArray(rec.skills)
			? rec.skills
			: typeof rec.skills === "string"
				? [rec.skills]
				: [];
		for (const rawSkill of rawSkills) {
			if (typeof rawSkill !== "string") continue;
			const cleaned = rawSkill.trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
			const rel = cleaned && cleaned !== "." ? assertSafeBundleRelativePath(cleaned) : "";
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
	return out;
}

async function fetchSourceItems(
	source: SkillCatalogSourceInfo,
	fetchOpts: SafeFetchOptions,
): Promise<RawCatalogItem[]> {
	if (source.kind === "agentskills") {
		const url = `https://api.github.com/repos/${source.repo}/git/trees/HEAD?recursive=1`;
		const { buffer } = await fetchSafeHttpsBuffer(url, {
			...fetchOpts,
			maxBytes: MAX_REMOTE_API_BYTES,
			accept: "application/vnd.github+json",
		});
		const payload = JSON.parse(buffer.toString("utf8")) as {
			sha?: string;
			tree?: Array<{ path?: string; type?: string; mode?: string }>;
		};
		if (!Array.isArray(payload.tree))
			throw new NshHostError("INVALID_RESPONSE", "Invalid GitHub tree response");
		return parseGitHubTreeItems(payload.tree, source, typeof payload.sha === "string" ? payload.sha : null);
	}
	if (source.kind === "claude-marketplace") {
		const url = `https://raw.githubusercontent.com/${source.repo}/main/.claude-plugin/marketplace.json`;
		const { buffer } = await fetchSafeHttpsBuffer(url, { ...fetchOpts, maxBytes: MAX_REMOTE_API_BYTES });
		return parseMarketplaceItems(buffer.toString("utf8"), source);
	}
	const url = "https://registry.npmjs.org/-/v1/search?text=keywords:pi-package&size=30";
	const { buffer } = await fetchSafeHttpsBuffer(url, { ...fetchOpts, maxBytes: MAX_REMOTE_API_BYTES });
	type NpmPkg = {
		name?: string;
		description?: string;
		links?: { homepage?: string; npm?: string };
		keywords?: string[];
	};
	const payload = JSON.parse(buffer.toString("utf8")) as { objects?: Array<{ package?: NpmPkg }> };
	return (payload.objects ?? []).flatMap(({ package: pkg }) => {
		if (!pkg?.name) return [];
		const slug = pkg.name
			.replace(/^@[^/]+\//u, "")
			.toLowerCase()
			.replaceAll(/[^a-z0-9._-]+/gu, "-");
		if (!isValidSkillSlug(slug)) return [];
		const base = makeCatalogItem({
			sourceId: "pi-packages",
			sourceRepo: "pi.dev/packages",
			slug,
			name: pkg.name,
			description: pkg.description ?? "",
			subdirPath: pkg.name,
			license: "公开索引",
			tags: (pkg.keywords ?? []).slice(0, 6),
			hasScripts: false,
			ref: "latest",
		});
		return [
			{
				...base,
				homepageUrl: pkg.links?.homepage || pkg.links?.npm || "https://pi.dev/packages",
				installSpec: `npm:${pkg.name}`,
			},
		];
	});
}

async function scanInstalledScopes(ctx: NshHostContext): Promise<Map<string, "global" | "project">> {
	const map = new Map<string, "global" | "project">();
	const globalSkillsDir = join(ctx.agentDir, "skills");
	const projectSkillsDir = join(ctx.defaultCwd, ".pi", "skills");
	for (const [dir, scope] of [
		[globalSkillsDir, "global"],
		[projectSkillsDir, "project"],
	] as const) {
		if (!existsSync(dir)) continue;
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const st = lstatSync(join(dir, entry.name, "SKILL.md"), { throwIfNoEntry: false });
			if (st?.isFile()) map.set(entry.name.toLowerCase(), scope);
		}
	}
	const loaded = (await ctx.backend.sessions?.listSlashCommandsForCwd(ctx.defaultCwd).catch(() => [])) ?? [];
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

function resolveSourceInfo(rawSource?: string): SkillCatalogSourceInfo {
	const key = rawSource?.trim() || "k-dense-scientific";
	const preset = PRESET_SKILL_CATALOG_SOURCES.find((s) => s.id === key);
	if (preset) return preset;
	const m = SAFE_GITHUB_REPO_RE.exec(key);
	if (m?.[1] && m[2] && !key.includes("..")) {
		return {
			id: "custom",
			label: key,
			repo: key,
			description: `自定义 GitHub Skill 仓库：${key}`,
			license: "按仓库 LICENSE 核对",
			kind: "agentskills",
			homepage: `https://github.com/${key}`,
		};
	}
	throw new NshHostError("INVALID_ARGS", `Unknown or invalid skill catalog source: ${key}`);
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
		const cacheKey = source.id === "custom" ? `custom:${source.repo}` : source.id;
		const now = Date.now();
		let cachedEntry = !params.refresh ? cache.get(cacheKey) : undefined;
		let cached = false;
		if (cachedEntry && cachedEntry.expiresAt > now) {
			cached = true;
		} else {
			try {
				const fetched = await fetchSourceItems(source, fetchOpts);
				cachedEntry = { items: fetched, warning: null, expiresAt: now + CACHE_TTL_MS };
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
		const q = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
		const items: RemoteSkillCatalogItem[] = cachedEntry.items
			.filter((item) => {
				if (!q) return true;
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
