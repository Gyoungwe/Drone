import sources from "./research-skill-sources.json";
import type { SkillCategory } from "./skill-catalog";
import { workflowProfile } from "./workflow-catalog";

/** Data only: importing this catalog never installs a package or grants tool permissions. */
export const RESEARCH_SKILL_SOURCES = sources.sources;
export type ResearchSkillSource =
	| "nature"
	| "scientific"
	| "anthropic-office"
	| "openai-bio"
	| "bioskills"
	| "academic";
interface ResearchSkillEntry {
	name: string;
	path: string;
	license: string;
	bundled: boolean;
	nonBioDefaultHidden?: boolean;
}
const profiles = new Map(
	sources.sources.flatMap((source) =>
		(source.skills as readonly ResearchSkillEntry[]).map(
			(skill) => [skill.name, { ...skill, source: source.id as ResearchSkillSource }] as const,
		),
	),
);
export const NON_BIO_DEFAULT_HIDDEN_SKILLS: ReadonlySet<string> = new Set(
	sources.sources.flatMap((source) =>
		(source.skills as readonly ResearchSkillEntry[])
			.filter((skill) => skill.nonBioDefaultHidden === true)
			.map((skill) => skill.name),
	),
);
export function isNonBioDefaultHiddenSkill(name: string): boolean {
	return NON_BIO_DEFAULT_HIDDEN_SKILLS.has(name.replace(/^skill:/, ""));
}
export function researchSkillProfile(name: string) {
	return profiles.get(name.replace(/^skill:/, ""));
}
export function researchSkillCategory(name: string): SkillCategory | undefined {
	if (!researchSkillProfile(name)) return undefined;
	if (name === "nature-shared") return "support";
	if (name === "nature-experiment-log") return "knowledge";
	const direction = workflowProfile(name)?.direction;
	return direction === "writing"
		? "writing"
		: direction === "presentation"
			? "presentation"
			: direction === "engineering"
				? "engineering"
				: "research";
}
