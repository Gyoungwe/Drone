import type { LoadedSkill } from "@drone/shared";
import { RESEARCH_SKILL_SOURCES, researchSkillProfile } from "@drone/shared";
import type { useT } from "../../i18n";

export interface SkillGroupEntry {
	source: string;
	scope: string;
	skills: { skill: LoadedSkill; sources: string[] }[];
}

export function skillSource(
	skillName: string,
	source: string,
	scope: string,
	upstream?: Pick<LoadedSkill, "repository" | "repositoryCommit" | "repositoryPath">,
): {
	key: string;
	profile?: ReturnType<typeof researchSkillProfile>;
	repository?: { url: string; path: string };
} {
	if (upstream?.repository) {
		const repository = upstream.repository.replace(/^https?:\/\/github\.com\//u, "");
		return {
			key: `github:${repository}`,
			repository: {
				url: `https://github.com/${repository}`,
				path: upstream.repositoryPath ?? "",
			},
		};
	}
	const profile = researchSkillProfile(skillName);
	if (!profile) return { key: source || scope };
	const sourceInfo = RESEARCH_SKILL_SOURCES.find((entry) => entry.id === profile.source);
	if (!sourceInfo) return { key: source || scope, profile };
	return {
		key: `github:${sourceInfo.repository}`,
		profile,
		repository: {
			url: `https://github.com/${sourceInfo.repository}`,
			path: profile?.path ?? "",
		},
	};
}

export function sourceLabel(source: string, scope: string, t: ReturnType<typeof useT>): string {
	if (source.startsWith("github:")) {
		const repository = source.slice("github:".length);
		const known = RESEARCH_SKILL_SOURCES.find((entry) => entry.repository === repository);
		return known ? t(`skillsConnections.sourceName.${known.id}` as never) : repository;
	}
	if (source.startsWith("npm:@gyoungwe/"))
		return `${source.slice("npm:".length)}（${t("skillsConnections.dronePlugin")}）`;
	if (scope === "project")
		return `${t("skillsConnections.projectSource")} · ${source.split(/[\\/]/u).pop() || source}`;
	if (source.includes(".agents/skills"))
		return `${t("skillsConnections.personalSource")} · ${source.split(/[\\/]/u).pop() || source}`;
	if (source === "builtin" || source.startsWith("inline:")) return t("skillsConnections.builtinSource");
	if (source === "auto") return t("skillsConnections.autoSource");
	if (source === "local") return t("skillsConnections.localSource");
	return source;
}

export function buildSkillGroups(settingsSkills: readonly LoadedSkill[] | undefined): SkillGroupEntry[] {
	const groups = new Map<string, SkillGroupEntry>();
	const byName = new Map<string, { skill: LoadedSkill; sources: string[] }>();
	for (const skill of settingsSkills ?? []) {
		const { key } = skillSource(skill.name, skill.source, skill.scope, skill);
		const existing = byName.get(skill.name);
		if (existing) {
			if (!existing.sources.includes(key)) existing.sources.push(key);
			continue;
		}
		const item = { skill, sources: [key] };
		byName.set(skill.name, item);
		const current = groups.get(key) ?? { source: key, scope: skill.scope, skills: [] };
		current.skills.push(item);
		groups.set(key, current);
	}
	return [...groups.values()];
}
