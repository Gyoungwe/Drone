import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	hasTrustRequiringProjectResources,
	loadSkillsFromDir,
	ProjectTrustStore,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import type { RouterConfig } from "./config.ts";

export interface LiveSkillsCache {
	skills?: Skill[];
	scannedDirs?: string[];
	projectPiTrusted?: boolean;
}

const realpathNative = realpathSync.native ?? realpathSync;

function canonicalPath(filePath: string): string {
	const resolved = resolve(filePath);
	const missing: string[] = [];
	let cur = resolved;
	while (!existsSync(cur)) {
		const parent = dirname(cur);
		if (parent === cur) return resolved;
		missing.push(basename(cur));
		cur = parent;
	}
	try {
		const base = realpathNative(cur);
		return missing.length ? join(base, ...missing.reverse()) : base;
	} catch {
		return resolved;
	}
}

export function isUnderDir(filePath: string, dir: string): boolean {
	if (!filePath.trim() || !dir.trim()) return false;
	const rel = relative(canonicalPath(dir), canonicalPath(filePath));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function readTrustDecision(agentDir: string, cwd: string): boolean | null {
	try {
		return new ProjectTrustStore(agentDir).get(cwd);
	} catch {
		return null;
	}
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
 * skill directories and trusted project skill directories, merging additions/updates/removals with Pi's
 * non-directory skills without bypassing project trust for untrusted protected workspaces.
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
	const decision = readTrustDecision(config.agentDir, cwd);
	const allowProjectSkills =
		decision !== false &&
		(decision === true || cache.projectPiTrusted || !hasTrustRequiringProjectResources(cwd));
	if (allowProjectSkills) {
		targets.push({ dir: join(cwd, ".pi", "skills"), scope: "project" });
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
