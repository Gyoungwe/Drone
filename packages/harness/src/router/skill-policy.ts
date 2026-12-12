import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent";
import { SKILL_POLICY_CHANNEL } from "@gyoungwe/drone-contracts";
import { type LiveSkillsCache, resolveLiveSkills } from "./live-skills.ts";
import { type RouterState, requireConfig } from "./router.ts";

export { SKILL_POLICY_CHANNEL } from "@gyoungwe/drone-contracts";

export interface SkillPolicyRequest {
	v: 1;
	sessionId: string;
	excludedSkills: string[];
}

/** Reads the host's session-bound skill exclusions over Pi's native versioned event channel. */
export function excludedSkillNames(pi: ExtensionAPI, sessionId: string): ReadonlySet<string> {
	const request: SkillPolicyRequest = { v: 1, sessionId, excludedSkills: [] };
	pi.events.emit(SKILL_POLICY_CHANNEL, request);
	return new Set(
		request.excludedSkills.filter((name): name is string => typeof name === "string" && name.length > 0),
	);
}

export function allowedLiveSkills(
	pi: ExtensionAPI,
	state: RouterState,
	cache: LiveSkillsCache,
	skills: readonly Skill[],
	cwd: string,
	dirty: boolean,
	sessionId: string,
): Skill[] {
	const excluded = excludedSkillNames(pi, sessionId);
	state.entries = state.entries.filter((entry) => entry.kind !== "skill" || !excluded.has(entry.name));
	return resolveLiveSkills(skills, requireConfig(state), cwd, dirty, cache).filter(
		(skill) => !excluded.has(skill.name),
	);
}
