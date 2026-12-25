import { join } from "node:path";
import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent";
import { SKILL_POLICY_CHANNEL } from "@gyoungwe/drone-contracts";
import type { RouterConfig } from "./config.ts";
import { isUnderDir, type LiveSkillsCache, resolveLiveSkills } from "./live-skills.ts";
import { type RouterState, requireConfig } from "./router.ts";
import { isSkillAllowedByPolicy, resolveTurnGatePolicy, turnSkillAllow } from "./turn-gate.ts";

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

/**
 * Rejects auto-discovered skills inherited from ancestor directories above `cwd` (e.g. a parent
 * monorepo's `.agents/skills/`). Keeps explicit selections, installed/bundled packages, trusted
 * user-level skill directories (`<agentDir>/skills`, `~/.agents/skills`), and skills inside `cwd`.
 */
export function isAllowedSkillLocation(skill: Skill, config: RouterConfig, cwd: string): boolean {
	if (skill.sourceInfo.source !== "auto" || skill.sourceInfo.origin === "package") return true;
	const filePath = skill.filePath || skill.sourceInfo.path;
	if (!filePath) return true;
	if (isUnderDir(filePath, cwd)) return true;
	if (isUnderDir(filePath, join(config.agentDir, "skills"))) return true;
	if (isUnderDir(filePath, join(config.homeDir, ".agents", "skills"))) return true;
	return false;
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
	const config = requireConfig(state);
	const policy = resolveTurnGatePolicy(pi, sessionId);
	const resolved = resolveLiveSkills(skills, config, cwd, dirty, cache);
	const locationAllowed = resolved.filter((skill) => isAllowedSkillLocation(skill, config, cwd));
	const allowed = turnSkillAllow(locationAllowed, policy);
	const allowedNames = new Set(allowed.map((skill) => skill.name));
	state.entries = state.entries.filter(
		(entry) =>
			entry.kind !== "skill" || (isSkillAllowedByPolicy(entry.name, policy) && allowedNames.has(entry.name)),
	);
	return allowed;
}
