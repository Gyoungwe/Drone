import { lstatSync, realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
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
	classifyCachedSkillOrigin,
	collectBaselineSkillsFromLocalOrBundled,
	hasStaleLegacyBaselineCache,
	loadBundledScienceSkills,
	pruneOldScienceCacheDirs,
	resolveScienceCacheDir,
	type SciencePackSourceOrigin,
	summarizeSourceOrigin,
} from "./science-bundled-source";
import {
	atomicReplaceDir,
	isStrictlyInsideDir,
	isValidScienceSkillSlug,
	readLocalScienceSkill,
	resolveLocalScienceSkills,
	resolveSkillsProjectionRoot,
} from "./science-local-source";
import {
	SCIENCE_SKILLS_BASELINE_COMMIT,
	SCIENCE_SKILLS_REPO,
	type SciencePackDefinition,
} from "./science-packs";
import {
	assertSafeTreeRelativePath,
	readSafeSourceTree,
	type SafeSourceFile,
	validateSourceTreeEntries,
} from "./source-tree";

export type ScienceSkillFetcher = (skillId: string, sourceUrl: string) => Promise<FetchedSkillBundle>;
export {
	pruneOldScienceCacheDirs,
	resolveScienceCacheDir,
	resolveSkillsProjectionRoot,
	type ScienceArchiveFetcher,
};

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
	baseOrigins: ReadonlySet<string>,
): Promise<MaterializePackResult> {
	const skillsCacheDir = join(cacheDir, "skills");
	if (!options.archiveFetcher && commitSha === SCIENCE_SKILLS_BASELINE_COMMIT) {
		try {
			const origin = await collectBaselineSkillsFromLocalOrBundled(
				agentDir,
				cacheDir,
				missingSkillIds,
				commitSha,
				{ ...options, initialOrigins: baseOrigins },
				async (id, files) => {
					await atomicReplaceDir(skillsCacheDir, id, files);
					collected.push(...prefixSkillFiles(id, files));
				},
			);
			return finishMaterialize(collected, false, commitSha, origin);
		} catch (err) {
			if (options.allowOfflineDegrade) return offlineDegrade(err, commitSha);
			throw err;
		}
	}
	const preferLocal = options.preferLocalUpgrade ?? options.archiveFetcher === undefined;
	const origins = new Set<string>(baseOrigins);
	try {
		const archiveSkills = await fetchScienceSkillsArchive(options.archiveFetcher, commitSha);
		for (const [skillId, files] of archiveSkills)
			if (!isIsolatedCredentialSkill(skillId)) await atomicReplaceDir(skillsCacheDir, skillId, files);
		await pruneOldScienceCacheDirs(agentDir, commitSha);
		const bundled = commitSha === SCIENCE_SKILLS_BASELINE_COMMIT ? loadBundledScienceSkills() : null;
		for (const id of missingSkillIds) {
			const local =
				preferLocal || !archiveSkills.has(id)
					? await readLocalScienceSkill(id, options.localPluginRoots)
					: null;
			const archive = archiveSkills.get(id);
			const bund = !local && !archive ? bundled?.get(id) : undefined;
			const resolved = local ?? archive ?? bund;
			if (!resolved)
				throw new NshHostError("INVALID_MANIFEST", `Skill "${id}" not found in science-skills@${commitSha}`);
			if (local || bund) await atomicReplaceDir(skillsCacheDir, id, resolved);
			collected.push(...prefixSkillFiles(id, resolved));
			origins.add(local ? "local_ag" : archive ? "cached_upstream" : "drone_bundled");
		}
		return finishMaterialize(collected, false, commitSha, summarizeSourceOrigin(origins));
	} catch (err) {
		if (options.archiveFetcher === undefined || options.localPluginRoots !== undefined) {
			const localMap = await resolveLocalScienceSkills(missingSkillIds, options.localPluginRoots);
			if (missingSkillIds.every((id) => localMap.has(id))) {
				for (const id of missingSkillIds) {
					const files = localMap.get(id) ?? [];
					await atomicReplaceDir(skillsCacheDir, id, files);
					collected.push(...prefixSkillFiles(id, files));
				}
				origins.add("local_ag");
				return finishMaterialize(collected, false, commitSha, summarizeSourceOrigin(origins));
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
	if (pack.skills.length === 0)
		return { files: [], fromCache: true, commitSha, sourceOrigin: "drone_bundled" };
	const cacheDir = resolveScienceCacheDir(agentDir, commitSha);
	const refreshLegacy =
		!options.fetcher &&
		!options.archiveFetcher &&
		commitSha === SCIENCE_SKILLS_BASELINE_COMMIT &&
		hasStaleLegacyBaselineCache(cacheDir, pack);
	const [collected, missing]: [SafeSourceFile[], string[]] = [[], []];
	const cachedOrigins = new Set<string>();
	for (const id of pack.skills) {
		if (!isValidScienceSkillSlug(id))
			throw new NshHostError("INVALID_PATH", `Invalid builtin skill id: ${id}`);
		const cached =
			refreshLegacy && BUNDLED_SCIENCE_PARITY_SKILLS.has(id)
				? null
				: await readCachedSkillFiles(cacheDir, id);
		if (cached) {
			collected.push(...cached);
			cachedOrigins.add(classifyCachedSkillOrigin(cacheDir, id, commitSha, options.localPluginRoots));
		} else {
			missing.push(id);
		}
	}
	if (!missing.length)
		return finishMaterialize(collected, true, commitSha, summarizeSourceOrigin(cachedOrigins));
	if (!options.fetcher)
		return materializeFromArchiveOrLocal(
			agentDir,
			cacheDir,
			missing,
			collected,
			commitSha,
			options,
			cachedOrigins,
		);
	for (const id of missing) {
		try {
			collected.push(...(await fetchAndCacheSkill(cacheDir, id, options.fetcher, commitSha)));
		} catch (err) {
			if (options.allowOfflineDegrade) return offlineDegrade(err, commitSha);
			throw err;
		}
	}
	cachedOrigins.add("cached_upstream");
	await pruneOldScienceCacheDirs(agentDir, commitSha);
	return finishMaterialize(collected, false, commitSha, summarizeSourceOrigin(cachedOrigins));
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
