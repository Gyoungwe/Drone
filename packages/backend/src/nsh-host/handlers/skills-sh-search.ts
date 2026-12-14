import { makeCatalogItem, type RawCatalogItem, SAFE_GITHUB_REPO_RE } from "./skills-catalog-data";
import {
	fetchSafeHttpsBuffer,
	MAX_REMOTE_API_BYTES,
	type SafeFetchOptions,
	safeJsonParse,
} from "./skills-fetch";
import { isValidSkillSlug } from "./skills-security";

const SKILLS_SH_SEARCH_URL = "https://skills.sh/api/search";
const SKILLS_SH_AUDIT_URL = "https://www.skills.sh/tele/audit";
const CLAUDE_HOSTED_MCP_RE = /(?:^|[./])mcp\.claude\.com(?:[/:?#]|$)/iu;

export function isHostedClaudeMcpReference(raw: unknown): boolean {
	if (typeof raw === "string") return CLAUDE_HOSTED_MCP_RE.test(raw);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const rec = raw as Record<string, unknown>;
	return (
		(typeof rec.url === "string" && CLAUDE_HOSTED_MCP_RE.test(rec.url)) ||
		(typeof rec.endpoint === "string" && CLAUDE_HOSTED_MCP_RE.test(rec.endpoint))
	);
}

interface SkillsShRawItem {
	readonly id?: string;
	readonly skillId?: string;
	readonly slug?: string;
	readonly name?: string;
	readonly source?: string;
	readonly repo?: string;
	readonly description?: string;
	readonly installs?: number;
}

export function parseSkillsShSearchPayload(rawText: string): RawCatalogItem[] {
	const parsed = safeJsonParse<unknown>(rawText);
	const rec =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	const list = Array.isArray(parsed)
		? parsed
		: Array.isArray(rec?.skills)
			? rec.skills
			: Array.isArray(rec?.results)
				? rec.results
				: Array.isArray(rec?.items)
					? rec.items
					: [];
	const out: RawCatalogItem[] = [];
	const seen = new Set<string>();
	for (const entry of list.slice(0, 60)) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const item = entry as SkillsShRawItem;
		const sourceRepo = (item.source ?? item.repo ?? "").trim();
		if (!SAFE_GITHUB_REPO_RE.test(sourceRepo) || sourceRepo.includes("..")) continue;
		const rawSlug = (item.skillId ?? item.slug ?? item.name ?? "").trim();
		const slug = rawSlug
			.toLowerCase()
			.replaceAll(/[^a-z0-9._-]+/gu, "-")
			.replaceAll(/^-+|-+$/gu, "");
		if (!slug || !isValidSkillSlug(slug)) continue;
		const dedupeKey = `${sourceRepo.toLowerCase()}/${slug}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		const installs =
			typeof item.installs === "number" && Number.isFinite(item.installs) ? item.installs : undefined;
		const base = makeCatalogItem({
			sourceId: "skills-sh",
			sourceRepo,
			slug,
			name: item.name?.trim() || slug,
			description:
				item.description?.trim() ||
				`${sourceRepo} · ${slug}${installs !== undefined ? ` (${installs} installs)` : ""}`,
			subdirPath: `skills/${slug}`,
			license: "按上游仓库 LICENSE 核对",
			tags: ["skills-sh", sourceRepo.split("/")[0]?.toLowerCase() ?? "community"],
			hasScripts: false,
		});
		out.push({
			...base,
			id: `skills-sh:${sourceRepo}:${slug}`,
			installSpec: `${sourceRepo}@${slug}`,
			...(installs !== undefined ? { installs } : {}),
		});
	}
	return out;
}

export async function searchSkillsSh(
	query: string,
	limit = 20,
	fetchOpts: SafeFetchOptions = {},
): Promise<RawCatalogItem[]> {
	const q = query.trim() || "bioinformatics";
	const bounded = Math.min(Math.max(1, Math.trunc(limit)), 50);
	const url = `${SKILLS_SH_SEARCH_URL}?q=${encodeURIComponent(q)}&limit=${bounded}`;
	const { buffer } = await fetchSafeHttpsBuffer(url, {
		...fetchOpts,
		maxBytes: MAX_REMOTE_API_BYTES,
		accept: "application/json",
		allowedHosts: ["skills.sh", "www.skills.sh"],
	});
	return parseSkillsShSearchPayload(buffer.toString("utf8"));
}

export async function fetchSkillsShAuditSummary(
	sourceRepo: string,
	skillId: string,
	fetchOpts: SafeFetchOptions = {},
): Promise<string | null> {
	if (!SAFE_GITHUB_REPO_RE.test(sourceRepo) || !isValidSkillSlug(skillId)) return null;
	const url = `${SKILLS_SH_AUDIT_URL}?source=${encodeURIComponent(sourceRepo)}&skills=${encodeURIComponent(skillId)}`;
	try {
		const { buffer } = await fetchSafeHttpsBuffer(url, {
			...fetchOpts,
			maxBytes: 256 * 1024,
			accept: "application/json",
			allowedHosts: ["www.skills.sh", "skills.sh"],
		});
		const parsed = safeJsonParse<Record<string, unknown>>(buffer.toString("utf8"));
		const skillAudit = parsed?.[skillId];
		if (!skillAudit || typeof skillAudit !== "object" || Array.isArray(skillAudit)) return null;
		const parts = Object.entries(skillAudit as Record<string, unknown>).flatMap(([scanner, info]) => {
			if (typeof info === "string" && info.trim()) return [`${scanner}:${info.trim()}`];
			if (info && typeof info === "object" && !Array.isArray(info)) {
				const risk = (info as Record<string, unknown>).risk;
				if (typeof risk === "string" && risk.trim()) return [`${scanner}:${risk.trim()}`];
			}
			return [];
		});
		return parts.length > 0 ? parts.join(", ") : null;
	} catch {
		return null;
	}
}
