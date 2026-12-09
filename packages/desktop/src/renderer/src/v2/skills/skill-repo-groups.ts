import { RESEARCH_SKILL_SOURCES, researchSkillProfile } from "@drone/shared";
import type { Language } from "../../i18n";
import type { BuiltinPackMeta } from "./builtin-skill-repos";
import { type CapItem, formatRepoDisplay } from "./capability-items";

export const DRONE_REPO = "Gyoungwe/Drone";
export const DRONE_REPO_URL = "https://github.com/Gyoungwe/Drone";
export const DRONE_EXTENSIONS_REPO = "Gyoungwe/drone-pi-extensions";
export const DRONE_EXTENSIONS_REPO_URL = "https://github.com/Gyoungwe/drone-pi-extensions";

export type SkillRepoGroupKind = "first-party" | "builtin-pack" | "custom-repo" | "github-repo" | "local";

export interface SkillRepoGroup {
	id: string;
	title: string;
	subtitle?: string;
	kind: SkillRepoGroupKind;
	repoUrl?: string;
	isBuiltinSource: boolean;
	builtinPack?: BuiltinPackMeta;
	builtinPackItem?: CapItem;
	customRepoItem?: CapItem;
	skills: CapItem[];
}

interface RepoIdentity {
	id: string;
	title: string;
	repoUrl?: string;
	kind: SkillRepoGroupKind;
	isBuiltinSource: boolean;
}

const SOURCE_REPO_BY_ID = new Map<string, string>(
	RESEARCH_SKILL_SOURCES.map((src) => [src.id, src.repository]),
);
const BUILTIN_REPO_KEYS = new Set<string>(RESEARCH_SKILL_SOURCES.map((src) => src.repository.toLowerCase()));

/** 从任意 GitHub / HTTP 仓库或子目录链接提取仓库根信息（owner/repo）。 */
export function extractRepoRoot(url: string): { slug: string; rootUrl: string } | null {
	if (!URL.canParse(url)) return null;
	const parsed = new URL(url);
	const [owner, repo] = parsed.pathname.split("/").filter(Boolean);
	if (parsed.hostname.toLowerCase() === "github.com" && owner && repo) {
		const slug = `${owner}/${repo.replace(/\.git$/u, "")}`;
		return { slug, rootUrl: `https://github.com/${slug}` };
	}
	const display = formatRepoDisplay(url);
	return {
		slug: display,
		rootUrl: `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`,
	};
}

function firstPartyIdentity(origin: "drone" | "extensions"): RepoIdentity {
	const isExt = origin === "extensions";
	const slug = isExt ? DRONE_EXTENSIONS_REPO : DRONE_REPO;
	return {
		id: `repo:${slug.toLowerCase()}`,
		title: slug,
		repoUrl: isExt ? DRONE_EXTENSIONS_REPO_URL : DRONE_REPO_URL,
		kind: "first-party",
		isBuiltinSource: true,
	};
}

function repoIdentityFromSlug(slug: string, rootUrl: string, fallbackKind: SkillRepoGroupKind): RepoIdentity {
	const lower = slug.toLowerCase();
	if (lower === DRONE_REPO.toLowerCase()) return firstPartyIdentity("drone");
	if (lower === DRONE_EXTENSIONS_REPO.toLowerCase()) return firstPartyIdentity("extensions");
	const isBuiltin = BUILTIN_REPO_KEYS.has(lower);
	return {
		id: `repo:${lower}`,
		title: slug,
		repoUrl: rootUrl,
		kind: isBuiltin && fallbackKind === "github-repo" ? "builtin-pack" : fallbackKind,
		isBuiltinSource: isBuiltin,
	};
}

function resolveSkillIdentity(item: CapItem, language: Language): RepoIdentity {
	if (item.repoUrl) {
		const root = extractRepoRoot(item.repoUrl);
		if (root) return repoIdentityFromSlug(root.slug, root.rootUrl, "github-repo");
	}
	const packMatch = item.address?.replaceAll("\\", "/").match(/\/skills\/research-packs\/([^/]+)\//u);
	if (packMatch?.[1]) {
		const repo = SOURCE_REPO_BY_ID.get(packMatch[1]);
		if (repo) return repoIdentityFromSlug(repo, `https://github.com/${repo}`, "builtin-pack");
	}
	const profile = researchSkillProfile(item.name);
	if (profile) {
		const repo = SOURCE_REPO_BY_ID.get(profile.source);
		if (repo) return repoIdentityFromSlug(repo, `https://github.com/${repo}`, "builtin-pack");
	}
	if (item.builtinOrigin) return firstPartyIdentity(item.builtinOrigin);
	return {
		id: "local",
		title: language === "zh" ? "本地技能" : "Local Skills",
		kind: "local",
		isBuiltinSource: false,
	};
}

function resolveContainerIdentity(item: CapItem, kind: "builtin-pack" | "custom-repo"): RepoIdentity {
	if (item.repoUrl) {
		const root = extractRepoRoot(item.repoUrl);
		if (root) return repoIdentityFromSlug(root.slug, root.rootUrl, kind);
	}
	return {
		id: `repo:${item.id.toLowerCase()}`,
		title: item.name,
		repoUrl: item.repoUrl,
		kind,
		isBuiltinSource: kind === "builtin-pack",
	};
}

function getOrCreateGroup(map: Map<string, SkillRepoGroup>, identity: RepoIdentity): SkillRepoGroup {
	const existing = map.get(identity.id);
	if (existing) return existing;
	const created: SkillRepoGroup = {
		id: identity.id,
		title: identity.title,
		kind: identity.kind,
		repoUrl: identity.repoUrl,
		isBuiltinSource: identity.isBuiltinSource,
		skills: [],
	};
	map.set(identity.id, created);
	return created;
}

function attachContainerMeta(group: SkillRepoGroup, item: CapItem): void {
	if (item.builtinPack) {
		group.builtinPack = item.builtinPack;
		group.builtinPackItem = item;
		group.isBuiltinSource = true;
		if (group.kind !== "first-party") group.kind = "builtin-pack";
		if (item.name && item.name.toLowerCase() !== group.title.toLowerCase()) {
			group.subtitle = item.name;
		}
		return;
	}
	if (item.repoId) {
		group.customRepoItem = item;
		if (group.kind !== "first-party" && group.kind !== "builtin-pack") {
			group.kind = "custom-repo";
		}
		if (item.name && item.name.toLowerCase() !== group.title.toLowerCase()) {
			group.subtitle = item.name;
		}
	}
}

function groupSortRank(group: SkillRepoGroup): number {
	if (group.kind === "first-party") {
		return group.title.toLowerCase() === DRONE_REPO.toLowerCase() ? 0 : 1;
	}
	if (group.skills.length > 0 && group.kind !== "local") return 2;
	if (group.kind === "local") return 3;
	return 4;
}

/** 将技能列表项（含内置源与自定义仓库）按来源仓库聚合为两级目录结构。 */
export function buildSkillRepoGroups(items: readonly CapItem[], language: Language): SkillRepoGroup[] {
	const map = new Map<string, SkillRepoGroup>();
	const skills: CapItem[] = [];

	for (const item of items) {
		if (item.builtinPack) {
			const group = getOrCreateGroup(map, resolveContainerIdentity(item, "builtin-pack"));
			attachContainerMeta(group, item);
		} else if (item.repoId) {
			const baseIdentity = resolveContainerIdentity(item, "custom-repo");
			const existing = map.get(baseIdentity.id);
			const conflictWithBuiltin =
				baseIdentity.kind === "first-party" ||
				baseIdentity.kind === "builtin-pack" ||
				existing?.kind === "first-party" ||
				existing?.kind === "builtin-pack";
			const conflictWithOtherCustom = Boolean(
				existing?.customRepoItem && existing.customRepoItem.repoId !== item.repoId,
			);
			const identity: RepoIdentity =
				conflictWithBuiltin || conflictWithOtherCustom
					? {
							id: `custom:${item.repoId}`,
							title: item.name || baseIdentity.title,
							repoUrl: item.repoUrl ?? baseIdentity.repoUrl,
							kind: "custom-repo",
							isBuiltinSource: false,
						}
					: baseIdentity;
			const group = getOrCreateGroup(map, identity);
			attachContainerMeta(group, item);
		} else {
			skills.push(item);
		}
	}

	for (const skill of skills) {
		const group = getOrCreateGroup(map, resolveSkillIdentity(skill, language));
		group.skills.push(skill);
	}

	return [...map.values()].sort((a, b) => {
		const rankDiff = groupSortRank(a) - groupSortRank(b);
		if (rankDiff !== 0) return rankDiff;
		if (b.skills.length !== a.skills.length) return b.skills.length - a.skills.length;
		return a.title.localeCompare(b.title);
	});
}
