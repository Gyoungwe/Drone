import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { loadSkillsFromDir, type Skill } from "@earendil-works/pi-coding-agent";
import type { RouterConfig } from "./config.ts";

export interface LiveSkillsCache {
	skills?: Skill[];
	scannedDirs?: string[];
	projectPiTrusted?: boolean;
}

function isUnderDir(filePath: string, dir: string): boolean {
	const rel = relative(resolve(dir), resolve(filePath));
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function hasProtectedPiResources(cwd: string): boolean {
	const piDir = join(cwd, ".pi");
	return (
		existsSync(join(piDir, "extensions")) ||
		existsSync(join(piDir, "settings.json")) ||
		existsSync(join(piDir, "mcp.json"))
	);
}

function hasProjectSkills(skills: readonly Skill[], cwd: string): boolean {
	return skills.some(
		(skill) => skill.sourceInfo.scope === "project" || (skill.filePath && isUnderDir(skill.filePath, cwd)),
	);
}

function scanDir(dir: string, scope: "user" | "project"): Skill[] {
	if (!existsSync(dir)) return [];
	const { skills } = loadSkillsFromDir({ dir, source: scope });
	return skills.map((skill) =>
		skill.sourceInfo.scope === scope ? skill : { ...skill, sourceInfo: { ...skill.sourceInfo, scope } },
	);
}

function mergeSkills(
	baseSkills: readonly Skill[],
	diskSkills: readonly Skill[],
	scannedDirs: readonly string[],
): Skill[] {
	const diskByName = new Map(diskSkills.map((skill) => [skill.name, skill]));
	const seen = new Set<string>();
	const merged: Skill[] = [];
	for (const skill of baseSkills) {
		const inScanned = scannedDirs.some((dir) => isUnderDir(skill.filePath, dir));
		const next = inScanned ? diskByName.get(skill.name) : skill;
		if (!next || seen.has(next.name)) continue;
		seen.add(next.name);
		merged.push(next);
	}
	for (const skill of diskSkills) {
		if (seen.has(skill.name)) continue;
		seen.add(skill.name);
		merged.push(skill);
	}
	return merged;
}

/**
 * Resolves live skills for the current turn. When `dirty` is true (or no snapshot exists yet), rescans user
 * skill directories and permitted project skill directories, merging additions/updates/removals with Pi's
 * non-directory skills (bundled extensions, npm packages, etc.) without restarting the session.
 */
export function resolveLiveSkills(
	baseSkills: readonly Skill[],
	config: RouterConfig,
	cwd: string,
	dirty: boolean,
	cache: LiveSkillsCache,
): Skill[] {
	if (cache.projectPiTrusted === undefined) {
		cache.projectPiTrusted = hasProjectSkills(baseSkills, cwd);
	}
	if (!dirty && cache.skills && cache.scannedDirs) {
		return mergeSkills(baseSkills, cache.skills, cache.scannedDirs);
	}
	const targets: Array<{ dir: string; scope: "user" | "project" }> = [
		{ dir: join(config.agentDir, "skills"), scope: "user" },
		{ dir: join(config.homeDir, ".agents", "skills"), scope: "user" },
	];
	if (cache.projectPiTrusted) {
		targets.push({ dir: join(cwd, ".pi", "skills"), scope: "project" });
		targets.push({ dir: join(cwd, ".agents", "skills"), scope: "project" });
	} else if (!hasProtectedPiResources(cwd)) {
		targets.push({ dir: join(cwd, ".agents", "skills"), scope: "project" });
	}
	const diskSkills: Skill[] = [];
	const seenDisk = new Set<string>();
	for (const { dir, scope } of targets) {
		for (const skill of scanDir(dir, scope)) {
			if (seenDisk.has(skill.name)) continue;
			seenDisk.add(skill.name);
			diskSkills.push(skill);
		}
	}
	const scannedDirs = targets.map((t) => t.dir);
	cache.skills = diskSkills;
	cache.scannedDirs = scannedDirs;
	return mergeSkills(baseSkills, diskSkills, scannedDirs);
}
