import type { BuiltinResearchSkillSource, LoadedSkill, SkillRepositoryRecord } from "@drone/shared";
import {
	BUILTIN_RESEARCH_SKILL_SOURCE_IDS,
	DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES,
	RESEARCH_SKILL_SOURCES,
	researchSkillProfile,
} from "@drone/shared";
import type { useT } from "../../i18n";
import type { SkillUpdateTarget } from "./capability-items";

type T = ReturnType<typeof useT>;

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const GITHUB_ROOT_RE = /^https:\/\/github\.com\/[^/]+\/[^/]+$/iu;
const GITHUB_REPO_RE = /^https:\/\/github\.com\/[^/]+\/[^/]+(?:\/tree\/.+)?$/iu;
const REMOVABLE_SOURCES = new Set(["user", "project", "local", "auto", "settings", "cli"]);

export const isHostPlugin = (name: string) =>
	name.startsWith("@gyoungwe/") || DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES.includes(name);

export const scopeText = (project: boolean, t: T) =>
	t(project ? "skillsConnections.v2.scopeProject" : "skillsConnections.v2.scopeUser");

export function formatRepoDisplay(url: string): string {
	if (!URL.canParse(url)) return url;
	const parsed = new URL(url);
	const segs = parsed.pathname.split("/").filter(Boolean);
	if (parsed.hostname.toLowerCase() === "github.com" && segs.length >= 2) return `${segs[0]}/${segs[1]}`;
	return `${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`;
}

export function normalizeWebRepoUrl(raw: string | undefined, allowShorthand = false): string | undefined {
	if (!raw || [...raw].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) return undefined;
	const body = raw.trim().replace(/^git\+/u, "");
	if (!body) return undefined;
	if (/^github:/iu.test(body)) {
		const slug = body
			.slice(7)
			.replace(/\.git$/u, "")
			.replaceAll(/^\/+|\/+$/gu, "");
		return OWNER_REPO_RE.test(slug) ? `https://github.com/${slug}` : undefined;
	}
	const scp = body.match(/^(?:[A-Za-z0-9_.-]+@)([A-Za-z0-9.-]+):([^#\s?]+)$/u);
	const clean = body.replace(/\.git$/u, "");
	if (!scp && allowShorthand && OWNER_REPO_RE.test(clean)) return `https://github.com/${clean}`;
	const cand =
		scp?.[1] && scp[2]
			? `https://${scp[1]}/${scp[2].replace(/\.git$/u, "").replaceAll(/^\/+|\/+$/gu, "")}`
			: body;
	if (!URL.canParse(cand)) return undefined;
	const u = new URL(cand);
	return (u.protocol === "https:" || u.protocol === "http:") && u.hostname
		? `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/u, "").replace(/\.git$/u, "")}`
		: undefined;
}

const RESEARCH_PACK_REPO_BY_ID = new Map<string, string>(
	RESEARCH_SKILL_SOURCES.map((src) => [src.id, src.repository]),
);

export function resolveResearchPackRepoUrl(skillPath: string): string | undefined {
	const packMatch = skillPath.replaceAll("\\", "/").match(/\/skills\/research-packs\/([^/]+)\//u);
	const repo = packMatch?.[1] ? RESEARCH_PACK_REPO_BY_ID.get(packMatch[1]) : undefined;
	return repo ? `https://github.com/${repo}` : undefined;
}

export function resolveSkillRepoUrl(skill: LoadedSkill): string | undefined {
	const repo = normalizeWebRepoUrl(skill.repository) ?? resolveResearchPackRepoUrl(skill.path);
	if (!repo || !skill.repositoryPath || !GITHUB_ROOT_RE.test(repo)) return repo;
	const dir = skill.repositoryPath
		.replaceAll("\\", "/")
		.replaceAll(/^\/+|\/+$/gu, "")
		.replace(/(?:^|\/)SKILL\.md$/iu, "");
	const segs = dir ? dir.split("/").filter(Boolean) : [];
	if (!segs.length || segs.some((s) => s === "." || s === "..")) return repo;
	return `${repo}/tree/HEAD/${segs.map(encodeURIComponent).join("/")}`;
}

export function resolveBuiltinOrigin(skill: LoadedSkill): "drone" | "extensions" | undefined {
	const p = skill.path.replaceAll("\\", "/");
	const isBuiltin =
		skill.source === "builtin" ||
		isHostPlugin(skill.source) ||
		/\/(?:node_modules|extension-packages|app\/resources)\//u.test(p);
	if (!isBuiltin) return undefined;
	return p.includes("/drone-pi-extensions/") ? "extensions" : "drone";
}

export function resolveSkillOrigin(skill: LoadedSkill, t: T) {
	const p = skill.path.replaceAll("\\", "/");
	const key =
		skill.source === "builtin" ||
		isHostPlugin(skill.source) ||
		/\/(?:node_modules|extension-packages|app\/resources)\//u.test(p)
			? "Builtin"
			: skill.scope === "project" || skill.source === "project"
				? "Project"
				: p.includes("/.config/magpie/") || p.includes("/skill-router/")
					? "ExternalSync"
					: "Local";
	return {
		label: t(`skillsConnections.v2.origin${key}`),
		short: t(`skillsConnections.v2.origin${key}Short`),
	};
}

export function resolveSkillUpdate(
	skill: LoadedSkill,
	repoUrl: string | undefined,
	matchedRepo: SkillRepositoryRecord | undefined,
): SkillUpdateTarget | undefined {
	if (matchedRepo)
		return {
			kind: "repo",
			repoId: matchedRepo.id,
			repoLabel: formatRepoDisplay(repoUrl ?? matchedRepo.source),
		};
	const packMatch = skill.path.replaceAll("\\", "/").match(/\/skills\/research-packs\/([^/]+)\//u);
	if (packMatch?.[1] && (BUILTIN_RESEARCH_SKILL_SOURCE_IDS as readonly string[]).includes(packMatch[1])) {
		return {
			kind: "official",
			sourceId: packMatch[1] as BuiltinResearchSkillSource,
			repoLabel: formatRepoDisplay(repoUrl ?? skill.name),
		};
	}
	const profile = researchSkillProfile(skill.name);
	if (profile) {
		return {
			kind: "official",
			...(profile.source !== "academic" ? { sourceId: profile.source } : {}),
			repoLabel: formatRepoDisplay(repoUrl ?? skill.name),
		};
	}
	if (!repoUrl || !GITHUB_REPO_RE.test(repoUrl)) return undefined;
	return /\/(?:\.agents|\.pi\/agent)\/skills\//u.test(skill.path.replaceAll("\\", "/"))
		? { kind: "github", skillPath: skill.path, repoUrl, repoLabel: formatRepoDisplay(repoUrl) }
		: undefined;
}

export const isRemovableSkill = (s: LoadedSkill, managed: ReadonlySet<string>) =>
	!(s.repository && managed.has(s.repository)) &&
	s.source !== "builtin" &&
	!isHostPlugin(s.source) &&
	!/\/(?:node_modules|extension-packages)\//u.test(s.path.replaceAll("\\", "/")) &&
	(s.scope === "user" || s.scope === "project" || s.source === "user" || s.source === "project") &&
	REMOVABLE_SOURCES.has(s.source);
