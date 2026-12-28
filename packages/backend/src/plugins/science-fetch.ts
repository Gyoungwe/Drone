import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import { assertNoSymlinkAncestors, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import type { FetchedSkillBundle } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import { type ComponentKey, type ComponentOwnersTable, makeComponentKey } from "./component-owners";
import { fetchScienceSkillsArchive, type ScienceArchiveFetcher } from "./science-archive";
import { SCIENCE_SKILLS_COMMIT, SCIENCE_SKILLS_REPO, type SciencePackDefinition } from "./science-packs";
import {
	assertSafeTreeRelativePath,
	copyStaticSnapshot,
	readSafeSourceTree,
	type SafeSourceFile,
	validateSourceTreeEntries,
} from "./source-tree";

export type ScienceSkillFetcher = (skillId: string, sourceUrl: string) => Promise<FetchedSkillBundle>;
export type { ScienceArchiveFetcher };

export interface MaterializePackOptions {
	readonly fetcher?: ScienceSkillFetcher;
	readonly archiveFetcher?: ScienceArchiveFetcher;
	/** When true, missing cache + offline network degrades cleanly to empty files with `degradedReason`. */
	readonly allowOfflineDegrade?: boolean;
}

export interface MaterializePackResult {
	readonly files: readonly SafeSourceFile[];
	readonly fromCache: boolean;
	readonly degradedReason?: string;
}

const SAFE_SKILL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const PACK_MATERIALIZE_LIMITS = { maxFiles: 512, maxFileBytes: 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024 };

function isValidSkillSlug(id: string): boolean {
	return SAFE_SKILL_SLUG_RE.test(id) && !id.includes("..") && !isPrototypeKey(id.toLowerCase());
}

function isStrictlyInside(candidate: string, root: string): boolean {
	const rel = relative(root, candidate);
	return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

async function atomicReplaceDir(
	parentDir: string,
	skillId: string,
	files: readonly SafeSourceFile[],
): Promise<void> {
	await assertNoSymlinkAncestors(parentDir);
	await mkdir(parentDir, { recursive: true, mode: 0o700 });
	const targetDir = resolve(parentDir, skillId);
	if (!isStrictlyInside(targetDir, resolve(parentDir))) {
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
	const dirStat = lstatSync(skillDir, { throwIfNoEntry: false });
	if (!dirStat) return null;
	await assertNoSymlinkAncestors(skillDir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new NshHostError("INVALID_PATH", `Refused unsafe cached skill directory: ${skillId}`);
	}
	const marker = join(skillDir, "SKILL.md");
	const mStat = lstatSync(marker, { throwIfNoEntry: false });
	if (!mStat) return null;
	if (mStat.isSymbolicLink() || !mStat.isFile() || mStat.nlink > 1) {
		throw new NshHostError("INVALID_PATH", `Refused unsafe cached SKILL.md: ${skillId}`);
	}
	if (!isStrictlyInside(realpathSync(skillDir), realpathSync(cacheDir))) {
		throw new NshHostError("INVALID_PATH", `Cached skill directory escapes cache root: ${skillId}`);
	}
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
	if (!normalized.some((f) => f.relativePath === "SKILL.md")) {
		throw new NshHostError("INVALID_MANIFEST", `Fetched skill "${skillId}" is missing SKILL.md`);
	}
	await atomicReplaceDir(join(cacheDir, "skills"), skillId, normalized);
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
	const missingSkillIds: string[] = [];

	for (const skillId of pack.skills) {
		if (!isValidSkillSlug(skillId)) {
			throw new NshHostError("INVALID_PATH", `Invalid builtin skill id: ${skillId}`);
		}
		const cached = await readCachedSkillFiles(cacheDir, skillId);
		if (cached) collected.push(...cached);
		else missingSkillIds.push(skillId);
	}
	if (missingSkillIds.length === 0) {
		return { files: validateSourceTreeEntries(collected, PACK_MATERIALIZE_LIMITS), fromCache: true };
	}

	// Default production path: single tarball archive download caches all 37 skills in 1 HTTP request
	// (eliminates 37*2=74 GitHub API calls that hit the 60/hr unauthenticated rate limit).
	if (!options.fetcher) {
		try {
			const archiveSkills = await fetchScienceSkillsArchive(options.archiveFetcher);
			for (const [skillId, files] of archiveSkills) {
				await atomicReplaceDir(join(cacheDir, "skills"), skillId, files);
			}
			for (const skillId of missingSkillIds) {
				const files = archiveSkills.get(skillId);
				if (!files) {
					throw new NshHostError(
						"INVALID_MANIFEST",
						`Skill "${skillId}" not found in science-skills@${SCIENCE_SKILLS_COMMIT} archive`,
					);
				}
				collected.push(
					...files.map((entry) => ({
						...entry,
						relativePath: assertSafeTreeRelativePath(`skills/${skillId}/${entry.relativePath}`),
					})),
				);
			}
			return { files: validateSourceTreeEntries(collected, PACK_MATERIALIZE_LIMITS), fromCache: false };
		} catch (err) {
			if (options.allowOfflineDegrade) {
				const msg = err instanceof Error ? err.message : String(err);
				return { files: [], fromCache: false, degradedReason: `science_skills_offline: ${msg}` };
			}
			throw err;
		}
	}

	const fetcher: ScienceSkillFetcher = options.fetcher;
	for (const skillId of missingSkillIds) {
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
		files: validateSourceTreeEntries(collected, PACK_MATERIALIZE_LIMITS),
		fromCache: false,
	};
}

/**
 * Reconciles `<projectionRoot>/<skillId>` on disk when a plugin or individual skill is toggled.
 * Only touches skills with `managedByDrone: true`; never deletes unmanaged user skills.
 */
export async function syncToggledSkillProjections(options: {
	readonly projectionRoot: string;
	readonly pluginsRootDir: string;
	readonly componentOwners: ComponentOwnersTable;
	readonly allPlugins: ReadonlyArray<{
		readonly installId: string;
		readonly activeRevision: string;
		readonly enabled: boolean;
		readonly disabledSkillIds: readonly string[];
	}>;
	readonly affectedSkillIds: readonly string[];
}): Promise<void> {
	for (const skillId of options.affectedSkillIds) {
		if (!isValidSkillSlug(skillId)) continue;
		const key = makeComponentKey("skill", skillId);
		const ownerRec = Object.hasOwn(options.componentOwners, key) ? options.componentOwners[key] : undefined;
		if (!ownerRec?.managedByDrone) continue;
		const activeProvider = options.allPlugins.find(
			(p) => ownerRec.owners.includes(p.installId) && p.enabled && !p.disabledSkillIds.includes(skillId),
		);
		if (!activeProvider) {
			await removeProjectedSkills(options.projectionRoot, [key]);
			continue;
		}
		const revisionSkillDir = join(
			options.pluginsRootDir,
			activeProvider.installId,
			"revisions",
			activeProvider.activeRevision,
			"skills",
			skillId,
		);
		const st = lstatSync(revisionSkillDir, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		await assertNoSymlinkAncestors(revisionSkillDir);
		if (!isStrictlyInside(realpathSync(revisionSkillDir), realpathSync(options.pluginsRootDir))) {
			throw new NshHostError("INVALID_PATH", `Revision skill directory escapes plugins root: ${skillId}`);
		}
		const entries = await readSafeSourceTree(revisionSkillDir);
		const prefixed = entries.map((e) => ({
			...e,
			relativePath: assertSafeTreeRelativePath(`skills/${skillId}/${e.relativePath}`),
		}));
		await projectManagedSkills(options.projectionRoot, prefixed, options.componentOwners);
	}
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
		if (!isValidSkillSlug(skillId)) continue;
		const key = makeComponentKey("skill", skillId);
		const ownerRec = Object.hasOwn(existingOwners, key) ? existingOwners[key] : undefined;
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
		if (!isValidSkillSlug(skillId) || !innerPath) continue;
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
		if (!Object.hasOwn(componentOwners, key) || !componentOwners[key]?.managedByDrone) continue;
		await atomicReplaceDir(projectionRoot, skillId, skillFiles);
		projected.push(skillId);
	}
	return projected.sort();
}

/** Removes projected skill directories ONLY for keys verified as Drone-managed last-owner removals. */
export async function removeProjectedSkills(
	projectionRoot: string,
	removableKeys: readonly ComponentKey[],
): Promise<readonly string[]> {
	if (removableKeys.length === 0) return [];
	const rootStat = lstatSync(projectionRoot, { throwIfNoEntry: false });
	if (!rootStat) return [];
	await assertNoSymlinkAncestors(projectionRoot);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new NshHostError("INVALID_PATH", "Refused symlink or non-directory at skill projection root");
	}
	const realRoot = realpathSync(projectionRoot);
	const removed: string[] = [];
	for (const key of removableKeys) {
		if (!key.startsWith("skill:")) continue;
		const skillId = key.slice("skill:".length);
		if (!isValidSkillSlug(skillId)) continue;
		const targetDir = resolve(projectionRoot, skillId);
		const st = lstatSync(targetDir, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		if (!isStrictlyInside(realpathSync(targetDir), realRoot)) {
			throw new NshHostError("INVALID_PATH", `Refused skill removal outside projection root: ${skillId}`);
		}
		await rm(targetDir, { recursive: true, force: true });
		removed.push(skillId);
	}
	return removed.sort();
}
