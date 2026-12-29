import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import { assertNoSymlinkAncestors, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";
import { isIsolatedCredentialSkill } from "./managed-env-hint";
import { ISOLATED_SCIENCE_SKILLS } from "./science-packs";
import {
	copyStaticSnapshot,
	DEFAULT_SOURCE_TREE_LIMITS,
	readSafeSourceTree,
	type SafeSourceFile,
} from "./source-tree";

export const LOCAL_ANTIGRAVITY_SCIENCE_PLUGINS = ["scientific-literature", "genomics"] as const;
const SAFE_SKILL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;

export const isValidScienceSkillSlug = (id: string): boolean =>
	SAFE_SKILL_SLUG_RE.test(id) && !id.includes("..") && !isPrototypeKey(id.toLowerCase());

export const isStrictlyInsideDir = (candidate: string, root: string): boolean => {
	const rel = relative(root, candidate);
	return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
};

export const getDefaultLocalSciencePluginRoots = (homeDir = homedir()): readonly string[] =>
	LOCAL_ANTIGRAVITY_SCIENCE_PLUGINS.map((name) => join(homeDir, ".gemini", "config", "plugins", name));

function assertRegularDirOrSkip(dirPath: string, label: string): boolean {
	const st = lstatSync(dirPath, { throwIfNoEntry: false });
	if (!st) return false;
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new NshHostError("INVALID_PATH", `Refused symlink or non-directory ${label}: ${dirPath}`);
	}
	return true;
}

/** Reads a skill from compliant local Antigravity plugin roots (`O_NOFOLLOW`, root confinement, no `__pycache__`/`.pyc`). */
export async function readLocalScienceSkill(
	skillId: string,
	roots: readonly string[] = getDefaultLocalSciencePluginRoots(),
): Promise<readonly SafeSourceFile[] | null> {
	if (!isValidScienceSkillSlug(skillId))
		throw new NshHostError("INVALID_PATH", `Invalid local science skill id: ${skillId}`);
	if (
		isIsolatedCredentialSkill(skillId) ||
		Object.hasOwn(ISOLATED_SCIENCE_SKILLS, skillId.trim().toLowerCase())
	)
		return null;

	for (const rawRoot of roots) {
		const pluginRoot = resolve(rawRoot);
		if (!assertRegularDirOrSkip(pluginRoot, "local plugin root")) continue;
		const skillsRoot = resolve(pluginRoot, "skills");
		if (!assertRegularDirOrSkip(skillsRoot, "local skills dir")) continue;
		const skillDir = resolve(skillsRoot, skillId);
		if (!isStrictlyInsideDir(skillDir, skillsRoot))
			throw new NshHostError("INVALID_PATH", `Local skill path escapes skills root: ${skillId}`);
		if (!assertRegularDirOrSkip(skillDir, "local skill")) continue;
		await assertNoSymlinkAncestors(skillDir);
		const real = realpathSync.native ?? realpathSync;
		if (!isStrictlyInsideDir(real(skillDir), real(skillsRoot)))
			throw new NshHostError("INVALID_PATH", `Local skill realpath escapes skills root: ${skillId}`);
		const validated = await readSafeSourceTree(skillDir, DEFAULT_SOURCE_TREE_LIMITS);
		if (!validated.some((f) => f.relativePath === "SKILL.md"))
			throw new NshHostError("INVALID_MANIFEST", `Local skill directory missing SKILL.md: ${skillDir}`);
		return validated;
	}
	return null;
}

export async function atomicReplaceDir(
	parentDir: string,
	skillId: string,
	files: readonly SafeSourceFile[],
): Promise<void> {
	await assertNoSymlinkAncestors(parentDir);
	await mkdir(parentDir, { recursive: true, mode: 0o700 });
	const targetDir = resolve(parentDir, skillId);
	if (!isStrictlyInsideDir(targetDir, resolve(parentDir))) {
		throw new NshHostError("INVALID_PATH", `Skill target escapes parent directory: ${skillId}`);
	}
	const existing = lstatSync(targetDir, { throwIfNoEntry: false });
	if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
		throw new NshHostError("INVALID_PATH", `Refused symlink or non-directory at skill target: ${skillId}`);
	}
	const tmpDir = join(parentDir, `.tmp-${skillId}-${randomUUID().slice(0, 12)}`);
	try {
		await copyStaticSnapshot(files, tmpDir);
		if (existing) await rm(targetDir, { recursive: true, force: true });
		await rename(tmpDir, targetDir);
	} catch (err) {
		await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
		throw err;
	}
}

export const resolveSkillsProjectionRoot = (
	agentDir: string,
	scope: PluginScope,
	projectCwd?: string,
): string =>
	scope === "project" && projectCwd ? join(projectCwd, ".pi", "skills") : join(agentDir, "skills");

export async function resolveLocalScienceSkills(
	skillIds: readonly string[],
	roots: readonly string[] = getDefaultLocalSciencePluginRoots(),
): Promise<ReadonlyMap<string, readonly SafeSourceFile[]>> {
	const found = new Map<string, readonly SafeSourceFile[]>();
	for (const skillId of skillIds) {
		const files = await readLocalScienceSkill(skillId, roots);
		if (files) found.set(skillId, files);
	}
	return found;
}
