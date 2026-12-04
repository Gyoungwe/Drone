import type { ResearchSkillSource } from "./research-skills";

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
	| { phase: "checking"; packs?: ResearchSkillUpdatePack[] }
	| { phase: "available"; packs: ResearchSkillUpdatePack[]; checkedAt: string }
	| { phase: "downloading"; packs: ResearchSkillUpdatePack[]; percent: number }
	| { phase: "ready"; packs: ResearchSkillUpdatePack[] }
	| { phase: "up-to-date"; packs?: ResearchSkillUpdatePack[]; checkedAt: string }
	| { phase: "error"; packs?: ResearchSkillUpdatePack[]; message: string; checkedAt?: string };
