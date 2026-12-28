import { existsSync, lstatSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import { assertNoSymlinkAncestors } from "../nsh-host/handlers/settings-guards";
import { type FetchedSkillBundle, fetchRemoteSkillBundle } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import { type ComponentKey, type ComponentOwnersTable, makeComponentKey } from "./component-owners";
import { SCIENCE_SKILLS_COMMIT, SCIENCE_SKILLS_REPO, type SciencePackDefinition } from "./science-packs";
import {
	assertSafeTreeRelativePath,
	copyStaticSnapshot,
	readSafeSourceTree,
	type SafeSourceFile,
	validateSourceTreeEntries,
} from "./source-tree";

export type ScienceSkillFetcher = (skillId: string, sourceUrl: string) => Promise<FetchedSkillBundle>;

export interface MaterializePackOptions {
	readonly fetcher?: ScienceSkillFetcher;
	/** When true, missing cache + offline network degrades cleanly to empty files with `degradedReason`. */
	readonly allowOfflineDegrade?: boolean;
}

export interface MaterializePackResult {
	readonly files: readonly SafeSourceFile[];
	readonly fromCache: boolean;
	readonly degradedReason?: string;
}

const SAFE_SKILL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;

export function resolveScienceCacheDir(agentDir: string): string {
	return join(agentDir, "drone", "plugins", "cache", `science-skills-${SCIENCE_SKILLS_COMMIT}`);
}

export function resolveSkillsProjectionRoot(
	agentDir: string,
	scope: PluginScope,
	projectCwd?: string,
): string {
	return scope === "project" && projectCwd ? join(projectCwd, ".pi", "skills") : join(agentDir, "skills");
}

function defaultSkillSourceUrl(skillId: string): string {
	return `https://github.com/${SCIENCE_SKILLS_REPO}/tree/${SCIENCE_SKILLS_COMMIT}/skills/${skillId}`;
}

async function readCachedSkillFiles(
	cacheDir: string,
	skillId: string,
): Promise<readonly SafeSourceFile[] | null> {
	const skillDir = join(cacheDir, "skills", skillId);
	const marker = join(skillDir, "SKILL.md");
	if (!existsSync(marker)) return null;
	const entries = await readSafeSourceTree(skillDir);
	return entries.map((entry) => ({
		...entry,
		relativePath: assertSafeTreeRelativePath(`skills/${skillId}/${entry.relativePath}`),
	}));
}

async function fetchAndCacheSkill(
	cacheDir: string,
	skillId: string,
	fetcher: ScienceSkillFetcher,
): Promise<readonly SafeSourceFile[]> {
	const bundle = await fetcher(skillId, defaultSkillSourceUrl(skillId));
	const normalized = validateSourceTreeEntries(
		bundle.files.map((f) => ({ relativePath: f.relativePath, content: f.content })),
	);
	const targetDir = join(cacheDir, "skills", skillId);
	await copyStaticSnapshot(normalized, targetDir);
	return normalized.map((entry) => ({
		...entry,
		relativePath: assertSafeTreeRelativePath(`skills/${skillId}/${entry.relativePath}`),
	}));
}

/**
 * Materializes real `skills/<id>/**` files for a built-in science pack from
 * `<agentDir>/drone/plugins/cache/science-skills-370f8f33/` or via GitHub fetch.
 */
export async function materializeBuiltinPackFiles(
	agentDir: string,
	pack: SciencePackDefinition,
	options: MaterializePackOptions = {},
): Promise<MaterializePackResult> {
	if (pack.skills.length === 0) return { files: [], fromCache: true };
	const cacheDir = resolveScienceCacheDir(agentDir);
	const collected: SafeSourceFile[] = [];
	let fromCache = true;
	const fetcher: ScienceSkillFetcher = options.fetcher ?? ((_id, url) => fetchRemoteSkillBundle(url));

	for (const skillId of pack.skills) {
		if (!SAFE_SKILL_SLUG_RE.test(skillId)) {
			throw new NshHostError("INVALID_PATH", `Invalid builtin skill id: ${skillId}`);
		}
		const cached = await readCachedSkillFiles(cacheDir, skillId);
		if (cached) {
			collected.push(...cached);
			continue;
		}
		fromCache = false;
		try {
			const fetched = await fetchAndCacheSkill(cacheDir, skillId, fetcher);
			collected.push(...fetched);
		} catch (err) {
			if (options.allowOfflineDegrade) {
				const msg = err instanceof Error ? err.message : String(err);
				return { files: [], fromCache: false, degradedReason: `science_skills_offline: ${msg}` };
			}
			throw err;
		}
	}

	return {
		files: collected.sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
		fromCache,
	};
}

/**
 * Detects skill directories that already exist on disk outside Drone plugin management
 * so install never overwrites user-authored skills and uninstall never deletes them.
 */
export function detectPreExistingUserSkills(
	projectionRoot: string,
	skillIds: readonly string[],
	existingOwners: ComponentOwnersTable,
): Set<ComponentKey> {
	const userKeys = new Set<ComponentKey>();
	for (const skillId of skillIds) {
		if (!SAFE_SKILL_SLUG_RE.test(skillId)) continue;
		const key = makeComponentKey("skill", skillId);
		const ownerRec = existingOwners[key];
		if (ownerRec?.managedByDrone) continue;
		const targetDir = join(projectionRoot, skillId);
		const st = lstatSync(targetDir, { throwIfNoEntry: false });
		if (st) userKeys.add(key);
	}
	return userKeys;
}

/**
 * Projects managed plugin skill files into `<projectionRoot>/<skillId>/` so `loadSkills()`
 * discovers them immediately. Never overwrites unmanaged user skill directories or symlinks.
 */
export async function projectManagedSkills(
	projectionRoot: string,
	files: readonly SafeSourceFile[],
	componentOwners: ComponentOwnersTable,
): Promise<readonly string[]> {
	const bySkill = new Map<string, SafeSourceFile[]>();
	for (const file of files) {
		const m = /^skills\/([^/]+)\/(.+)$/u.exec(file.relativePath);
		if (!m) continue;
		const skillId = m[1] ?? "";
		const innerPath = m[2] ?? "";
		if (!SAFE_SKILL_SLUG_RE.test(skillId) || !innerPath) continue;
		const list = bySkill.get(skillId) ?? [];
		list.push({ ...file, relativePath: assertSafeTreeRelativePath(innerPath) });
		bySkill.set(skillId, list);
	}
	if (bySkill.size === 0) return [];

	await assertNoSymlinkAncestors(projectionRoot);
	await mkdir(projectionRoot, { recursive: true, mode: 0o700 });
	const projected: string[] = [];

	for (const [skillId, skillFiles] of bySkill) {
		const key = makeComponentKey("skill", skillId);
		if (!componentOwners[key]?.managedByDrone) continue;
		const targetDir = join(projectionRoot, skillId);
		const st = lstatSync(targetDir, { throwIfNoEntry: false });
		if (st?.isSymbolicLink()) {
			throw new NshHostError("INVALID_PATH", `Refused symlink at skill projection target: ${skillId}`);
		}
		if (st) await rm(targetDir, { recursive: true, force: true });
		await copyStaticSnapshot(skillFiles, targetDir);
		projected.push(skillId);
	}
	return projected.sort();
}

/** Removes projected skill directories ONLY for keys verified as Drone-managed last-owner removals. */
export async function removeProjectedSkills(
	projectionRoot: string,
	removableKeys: readonly ComponentKey[],
): Promise<readonly string[]> {
	const removed: string[] = [];
	for (const key of removableKeys) {
		if (!key.startsWith("skill:")) continue;
		const skillId = key.slice("skill:".length);
		if (!SAFE_SKILL_SLUG_RE.test(skillId)) continue;
		const targetDir = join(projectionRoot, skillId);
		const st = lstatSync(targetDir, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		await rm(targetDir, { recursive: true, force: true });
		removed.push(skillId);
	}
	return removed.sort();
}
