import { constants, lstatSync, realpathSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { assertNoSymlinkAncestors, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";
import { ISOLATED_SCIENCE_SKILLS } from "./science-packs";
import {
	assertSafeTreeRelativePath,
	DEFAULT_SOURCE_TREE_LIMITS,
	type SafeSourceFile,
	validateSourceTreeEntries,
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

async function readRegularNoFollowBounded(filePath: string, maxBytes: number): Promise<Buffer> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const handle = await open(filePath, flags);
	try {
		const st = await handle.stat();
		if (!st.isFile() || st.nlink > 1)
			throw new NshHostError("INVALID_PATH", `Refused non-regular or hardlinked file: ${filePath}`);
		if (st.size > maxBytes)
			throw new NshHostError("BUNDLE_TOO_LARGE", `Local skill file exceeds size limit (${maxBytes} bytes)`);
		const buf = await handle.readFile();
		if (buf.byteLength > maxBytes)
			throw new NshHostError("BUNDLE_TOO_LARGE", "Local skill file grew beyond size limit while reading");
		return buf;
	} finally {
		await handle.close();
	}
}

async function readCleanLocalSkillDir(skillDir: string): Promise<readonly SafeSourceFile[]> {
	const cfg = DEFAULT_SOURCE_TREE_LIMITS;
	const entries: Array<{ relativePath: string; content: Buffer }> = [];
	const seenDirs = new Set<string>();
	let remaining = cfg.maxTotalBytes;

	async function walk(prefix: string, depth: number): Promise<void> {
		if (depth > cfg.maxDepth)
			throw new NshHostError("INVALID_PATH", `Local skill nesting exceeds max depth (${cfg.maxDepth})`);
		for (const item of await readdir(join(skillDir, prefix), { withFileTypes: true })) {
			if (item.isSymbolicLink() || (!item.isDirectory() && !item.isFile()))
				throw new NshHostError("INVALID_PATH", `Refused symlink or special file: ${prefix}${item.name}`);
			const low = item.name.toLowerCase();
			if (item.isDirectory() && low === "__pycache__") continue;
			if (item.isFile() && (low === ".ds_store" || low.endsWith(".pyc") || low.endsWith(".pyo"))) continue;
			const rel = assertSafeTreeRelativePath(`${prefix}${item.name}`, cfg.maxDepth);
			if (item.isDirectory()) {
				const lowerRel = rel.toLowerCase();
				if (seenDirs.has(lowerRel)) throw new NshHostError("CASE_COLLISION", `Directory collision: ${rel}`);
				seenDirs.add(lowerRel);
				await walk(`${rel}/`, depth + 1);
				continue;
			}
			if (entries.length >= cfg.maxFiles)
				throw new NshHostError("BUNDLE_TOO_LARGE", `Local skill exceeds file count limit (${cfg.maxFiles})`);
			const content = await readRegularNoFollowBounded(
				join(skillDir, rel),
				Math.min(remaining, cfg.maxFileBytes),
			);
			remaining -= content.byteLength;
			entries.push({ relativePath: rel, content });
		}
	}

	await walk("", 1);
	const validated = validateSourceTreeEntries(entries, cfg);
	if (!validated.some((f) => f.relativePath === "SKILL.md"))
		throw new NshHostError("INVALID_MANIFEST", `Local skill directory missing SKILL.md: ${skillDir}`);
	return validated;
}

/** Reads a skill from compliant local Antigravity plugin roots (`O_NOFOLLOW`, root confinement, no `__pycache__`/`.pyc`). */
export async function readLocalScienceSkill(
	skillId: string,
	roots: readonly string[] = getDefaultLocalSciencePluginRoots(),
): Promise<readonly SafeSourceFile[] | null> {
	if (!isValidScienceSkillSlug(skillId))
		throw new NshHostError("INVALID_PATH", `Invalid local science skill id: ${skillId}`);
	if (skillId === "credentials" || Object.hasOwn(ISOLATED_SCIENCE_SKILLS, skillId)) return null;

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
		if (!isStrictlyInsideDir(realpathSync(skillDir), realpathSync(skillsRoot)))
			throw new NshHostError("INVALID_PATH", `Local skill realpath escapes skills root: ${skillId}`);
		return readCleanLocalSkillDir(skillDir);
	}
	return null;
}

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
