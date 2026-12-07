import type { ResearchSkillSource } from "./research-skills";

export const BUILTIN_RESEARCH_SKILL_SOURCE_IDS = [
	"nature",
	"scientific",
	"anthropic-office",
	"openai-bio",
	"bioskills",
] as const;

export type BuiltinResearchSkillSource = Exclude<ResearchSkillSource, "academic">;

export interface ResearchSkillUpdatePack {
	id: BuiltinResearchSkillSource;
	repository?: string;
	/** Currently installed commit hash in Pi native skills dir, or null when not downloaded yet. */
	installedCommit?: string | null;
	/** Number of permissive skills installed for this source. */
	skillCount?: number;
	installedAt?: string;
	updateAvailable?: boolean;
}

export type ResearchSkillUpdateState =
	| { phase: "idle"; packs: ResearchSkillUpdatePack[] }
	| { phase: "checking"; packs?: ResearchSkillUpdatePack[]; activePackId?: BuiltinResearchSkillSource }
	| { phase: "available"; packs: ResearchSkillUpdatePack[]; checkedAt: string }
	| {
			phase: "downloading";
			packs: ResearchSkillUpdatePack[];
			percent: number;
			activePackId?: BuiltinResearchSkillSource;
	  }
	| { phase: "ready"; packs: ResearchSkillUpdatePack[] }
	| { phase: "up-to-date"; packs?: ResearchSkillUpdatePack[]; checkedAt: string }
	| {
			phase: "error";
			packs?: ResearchSkillUpdatePack[];
			message: string;
			checkedAt?: string;
			activePackId?: BuiltinResearchSkillSource;
	  };
