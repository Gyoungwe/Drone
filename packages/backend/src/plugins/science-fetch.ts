import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import { assertNoSymlinkAncestors } from "../nsh-host/handlers/settings-guards";
import type { FetchedSkillBundle } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import { type ComponentKey, type ComponentOwnersTable, makeComponentKey } from "./component-owners";
import { isIsolatedCredentialSkill, withManagedCredentialsNotice } from "./managed-env-hint";
import {
	assertValidScienceCommit,
	fetchScienceSkillsArchive,
	type ScienceArchiveFetcher,
} from "./science-archive";
import {
	BUNDLED_SCIENCE_ARCHIVE_SHA256,
	BUNDLED_SCIENCE_PARITY_SKILLS,
	collectBaselineSkillsFromLocalOrBundled,
	hasStaleLegacyBaselineCache,
	loadBundledScienceSkills,
	pruneOldScienceCacheDirs,
	resolveScienceCacheDir,
	type SciencePackSourceOrigin,
	summarizeSourceOrigin,
} from "./science-bundled-source";
import {
	isStrictlyInsideDir,
	isValidScienceSkillSlug,
	readLocalScienceSkill,
	resolveLocalScienceSkills,
} from "./science-local-source";
import {
	SCIENCE_SKILLS_BASELINE_COMMIT,
	SCIENCE_SKILLS_REPO,
	type SciencePackDefinition,
} from "./science-packs";
import {
	assertSafeTreeRelativePath,
	copyStaticSnapshot,
	readSafeSourceTree,
	type SafeSourceFile,
	validateSourceTreeEntries,
} from "./source-tree";

export type ScienceSkillFetcher = (skillId: string, sourceUrl: string) => Promise<FetchedSkillBundle>;
export { pruneOldScienceCacheDirs, resolveScienceCacheDir, type ScienceArchiveFetcher };

export interface MaterializePackOptions {
	readonly fetcher?: ScienceSkillFetcher;
	readonly archiveFetcher?: ScienceArchiveFetcher;
	readonly commitSha?: string;
	readonly allowOfflineDegrade?: boolean;
	readonly localPluginRoots?: readonly string[];
	readonly preferLocalUpgrade?: boolean;
}

export interface MaterializePackResult {
	readonly files: readonly SafeSourceFile[];
	readonly fromCache: boolean;
	readonly commitSha: string;
	readonly sourceOrigin?: SciencePackSourceOrigin;
	readonly bundleSha256?: string;
	readonly degradedReason?: string;
}

const PACK_MATERIALIZE_LIMITS = { maxFiles: 512, maxFileBytes: 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024 };
const realpathNative = (p: string): string => (realpathSync.native ?? realpathSync)(p);

async function atomicReplaceDir(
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
	if (existing && (existing.isSymbolicLink() || !existing.isDirectory()))
		throw new NshHostError("INVALID_PATH", `Refused symlink or non-directory at skill target: ${skillId}`);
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

const defaultSkillSourceUrl = (skillId: string, commitSha = SCIENCE_SKILLS_BASELINE_COMMIT): string =>
	`https://github.com/${SCIENCE_SKILLS_REPO}/tree/${assertValidScienceCommit(commitSha)}/skills/${skillId}`;

const prefixSkillFiles = (skillId: string, files: readonly SafeSourceFile[]): SafeSourceFile[] =>
	files.map((entry) => ({
		...entry,
		relativePath: assertSafeTreeRelativePath(`skills/${skillId}/${entry.relativePath}`),
	}));

async function readCachedSkillFiles(
	cacheDir: string,
	skillId: string,
): Promise<readonly SafeSourceFile[] | null> {
	const skillDir = join(cacheDir, "skills", skillId);
	const st = lstatSync(skillDir, { throwIfNoEntry: false });
	if (!st) return null;
	await assertNoSymlinkAncestors(skillDir);
	if (st.isSymbolicLink() || !st.isDirectory())
		throw new NshHostError("INVALID_PATH", `Refused unsafe cached skill directory: ${skillId}`);
	const mStat = lstatSync(join(skillDir, "SKILL.md"), { throwIfNoEntry: false });
	if (!mStat) return null;
	if (mStat.isSymbolicLink() || !mStat.isFile() || mStat.nlink > 1)
		throw new NshHostError("INVALID_PATH", `Refused unsafe cached SKILL.md: ${skillId}`);
	if (!isStrictlyInsideDir(realpathNative(skillDir), realpathNative(cacheDir)))
		throw new NshHostError("INVALID_PATH", `Cached skill directory escapes cache root: ${skillId}`);
	return prefixSkillFiles(skillId, await readSafeSourceTree(skillDir));
}

async function fetchAndCacheSkill(
	cacheDir: string,
	skillId: string,
	fetcher: ScienceSkillFetcher,
	commitSha: string,
): Promise<readonly SafeSourceFile[]> {
	const bundle = await fetcher(skillId, defaultSkillSourceUrl(skillId, commitSha));
	const normalized = validateSourceTreeEntries(
		bundle.files.map((f) => ({ relativePath: f.relativePath, content: f.content })),
	);
	if (!normalized.some((f) => f.relativePath === "SKILL.md"))
		throw new NshHostError("INVALID_MANIFEST", `Fetched skill "${skillId}" is missing SKILL.md`);
	await atomicReplaceDir(join(cacheDir, "skills"), skillId, normalized);
	return prefixSkillFiles(skillId, normalized);
}

const finishMaterialize = (
	collected: readonly SafeSourceFile[],
	fromCache: boolean,
	commitSha: string,
	sourceOrigin?: SciencePackSourceOrigin,
): MaterializePackResult => ({
	files: validateSourceTreeEntries(collected, PACK_MATERIALIZE_LIMITS),
	fromCache,
	commitSha,
	...(sourceOrigin ? { sourceOrigin } : {}),
	...(sourceOrigin === "drone_bundled" || sourceOrigin === "mixed"
		? { bundleSha256: BUNDLED_SCIENCE_ARCHIVE_SHA256 }
		: {}),
});

const offlineDegrade = (err: unknown, commitSha: string): MaterializePackResult => ({
	files: [],
	fromCache: false,
	commitSha,
	degradedReason: `science_skills_offline: ${err instanceof Error ? err.message : String(err)}`,
});

async function materializeFromArchiveOrLocal(
	agentDir: string,
	cacheDir: string,
	missingSkillIds: readonly string[],
	collected: SafeSourceFile[],
	commitSha: string,
	options: MaterializePackOptions,
): Promise<MaterializePackResult> {
	const skillsCacheDir = join(cacheDir, "skills");
	if (!options.archiveFetcher && commitSha === SCIENCE_SKILLS_BASELINE_COMMIT) {
		try {
			const origin = await collectBaselineSkillsFromLocalOrBundled(
				agentDir,
				cacheDir,
				missingSkillIds,
				commitSha,
				options,
				async (skillId, files) => {
					await atomicReplaceDir(skillsCacheDir, skillId, files);
					collected.push(...prefixSkillFiles(skillId, files));
				},
			);
			return finishMaterialize(collected, false, commitSha, origin);
		} catch (err) {
			if (options.allowOfflineDegrade) return offlineDegrade(err, commitSha);
			throw err;
		}
	}
	const preferLocal = options.preferLocalUpgrade ?? options.archiveFetcher === undefined;
	const origins = new Set<string>();
	try {
		const archiveSkills = await fetchScienceSkillsArchive(options.archiveFetcher, commitSha);
		for (const [skillId, files] of archiveSkills)
			if (!isIsolatedCredentialSkill(skillId)) await atomicReplaceDir(skillsCacheDir, skillId, files);
		await pruneOldScienceCacheDirs(agentDir, commitSha);
		const bundled = commitSha === SCIENCE_SKILLS_BASELINE_COMMIT ? loadBundledScienceSkills() : null;
		for (const skillId of missingSkillIds) {
			const localFiles =
				preferLocal || !archiveSkills.has(skillId)
					? await readLocalScienceSkill(skillId, options.localPluginRoots)
					: null;
			const archiveFiles = archiveSkills.get(skillId);
			const bundledFiles = !localFiles && !archiveFiles ? bundled?.get(skillId) : undefined;
			const resolved = localFiles ?? archiveFiles ?? bundledFiles;
			if (!resolved)
				throw new NshHostError(
					"INVALID_MANIFEST",
					`Skill "${skillId}" not found in science-skills@${commitSha}`,
				);
			if (localFiles || bundledFiles) await atomicReplaceDir(skillsCacheDir, skillId, resolved);
			collected.push(...prefixSkillFiles(skillId, resolved));
			origins.add(localFiles ? "local_ag" : archiveFiles ? "upstream_archive" : "drone_bundled");
		}
		return finishMaterialize(collected, false, commitSha, summarizeSourceOrigin(origins));
	} catch (err) {
		if (options.archiveFetcher === undefined || options.localPluginRoots !== undefined) {
			const localMap = await resolveLocalScienceSkills(missingSkillIds, options.localPluginRoots);
			if (missingSkillIds.every((id) => localMap.has(id))) {
				for (const skillId of missingSkillIds) {
					const files = localMap.get(skillId) ?? [];
					await atomicReplaceDir(skillsCacheDir, skillId, files);
					collected.push(...prefixSkillFiles(skillId, files));
				}
				return finishMaterialize(collected, false, commitSha, "local_ag");
			}
		}
		if (options.allowOfflineDegrade) return offlineDegrade(err, commitSha);
		throw err;
	}
}

/** Materializes `skills/<id>/**` from cache, Drone locked bundle, upstream `science-skills` archive, or local Antigravity plugins. */
export async function materializeBuiltinPackFiles(
	agentDir: string,
	pack: SciencePackDefinition,
	options: MaterializePackOptions = {},
): Promise<MaterializePackResult> {
	const commitSha = assertValidScienceCommit(options.commitSha);
	if (pack.skills.length === 0) return { files: [], fromCache: true, commitSha, sourceOrigin: "cache" };
	const cacheDir = resolveScienceCacheDir(agentDir, commitSha);
	const refreshLegacy =
		!options.fetcher &&
		!options.archiveFetcher &&
		commitSha === SCIENCE_SKILLS_BASELINE_COMMIT &&
		hasStaleLegacyBaselineCache(cacheDir, pack);
	const collected: SafeSourceFile[] = [];
	const missingSkillIds: string[] = [];
	for (const skillId of pack.skills) {
		if (!isValidScienceSkillSlug(skillId))
			throw new NshHostError("INVALID_PATH", `Invalid builtin skill id: ${skillId}`);
		const forceUpgrade = refreshLegacy && BUNDLED_SCIENCE_PARITY_SKILLS.has(skillId);
		const cached = forceUpgrade ? null : await readCachedSkillFiles(cacheDir, skillId);
		if (cached) collected.push(...cached);
		else missingSkillIds.push(skillId);
	}
	if (missingSkillIds.length === 0) return finishMaterialize(collected, true, commitSha, "cache");
	if (!options.fetcher)
		return materializeFromArchiveOrLocal(agentDir, cacheDir, missingSkillIds, collected, commitSha, options);
	for (const skillId of missingSkillIds) {
		try {
			collected.push(...(await fetchAndCacheSkill(cacheDir, skillId, options.fetcher, commitSha)));
		} catch (err) {
			if (options.allowOfflineDegrade) return offlineDegrade(err, commitSha);
			throw err;
		}
	}
	await pruneOldScienceCacheDirs(agentDir, commitSha);
	return finishMaterialize(collected, false, commitSha, "upstream_archive");
}

/** Reconciles `<projectionRoot>/<skillId>` on disk for Drone-managed skills when toggled; never deletes unmanaged user skills. */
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
		if (!isValidScienceSkillSlug(skillId)) continue;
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
		if (!isStrictlyInsideDir(realpathNative(revisionSkillDir), realpathNative(options.pluginsRootDir))) {
			throw new NshHostError("INVALID_PATH", `Revision skill directory escapes plugins root: ${skillId}`);
		}
		const prefixed = prefixSkillFiles(skillId, await readSafeSourceTree(revisionSkillDir));
		await projectManagedSkills(options.projectionRoot, prefixed, options.componentOwners);
	}
}

/** Detects pre-existing unmanaged user skills on disk so install never overwrites and uninstall never deletes them. */
export function detectPreExistingUserSkills(
	projectionRoot: string,
	skillIds: readonly string[],
	existingOwners: ComponentOwnersTable,
): Set<ComponentKey> {
	const userKeys = new Set<ComponentKey>();
	for (const skillId of skillIds) {
		if (!isValidScienceSkillSlug(skillId)) continue;
		const key = makeComponentKey("skill", skillId);
		if (Object.hasOwn(existingOwners, key) && existingOwners[key]?.managedByDrone) continue;
		if (lstatSync(join(projectionRoot, skillId), { throwIfNoEntry: false })) userKeys.add(key);
	}
	return userKeys;
}

/** Projects managed plugin skill files into `<projectionRoot>/<skillId>/`; never overwrites unmanaged user skills or symlinks. */
export async function projectManagedSkills(
	projectionRoot: string,
	files: readonly SafeSourceFile[],
	componentOwners: ComponentOwnersTable,
): Promise<readonly string[]> {
	const bySkill = new Map<string, SafeSourceFile[]>();
	for (const file of files) {
		const m = /^skills\/([^/]+)\/(.+)$/u.exec(file.relativePath);
		const [skillId, innerPath] = [m?.[1] ?? "", m?.[2] ?? ""];
		if (!isValidScienceSkillSlug(skillId) || !innerPath || isIsolatedCredentialSkill(skillId)) continue;
		const list = bySkill.get(skillId) ?? [];
		list.push(
			withManagedCredentialsNotice(skillId, { ...file, relativePath: assertSafeTreeRelativePath(innerPath) }),
		);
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
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
		throw new NshHostError("INVALID_PATH", "Refused symlink or non-directory at skill projection root");
	const realRoot = realpathNative(projectionRoot);
	const removed: string[] = [];
	for (const key of removableKeys) {
		if (!key.startsWith("skill:")) continue;
		const skillId = key.slice("skill:".length);
		if (!isValidScienceSkillSlug(skillId)) continue;
		const targetDir = resolve(projectionRoot, skillId);
		const st = lstatSync(targetDir, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		if (!isStrictlyInsideDir(realpathNative(targetDir), realRoot))
			throw new NshHostError("INVALID_PATH", `Refused skill removal outside projection root: ${skillId}`);
		await rm(targetDir, { recursive: true, force: true });
		removed.push(skillId);
	}
	return removed.sort();
}

export * from "./science-skill-backfill";
