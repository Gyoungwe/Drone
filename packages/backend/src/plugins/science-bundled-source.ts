import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResourceSourceOrigin } from "@gyoungwe/drone-contracts/nsh-protocol";
import { assertNoSymlinkAncestors } from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";
import { isIsolatedCredentialSkill } from "./managed-env-hint";
import { assertValidScienceCommit, extractSkillsFromTarGz } from "./science-archive";
import {
	getDefaultLocalSciencePluginRoots,
	isStrictlyInsideDir,
	readLocalScienceSkill,
} from "./science-local-source";
import {
	SCIENCE_SKILLS_BASELINE_COMMIT,
	SCIENCE_SKILLS_REPO,
	type SciencePackDefinition,
} from "./science-packs";
import type { SafeSourceFile } from "./source-tree";

export const BUNDLED_SCIENCE_ARCHIVE_FILENAME = "science-skills-locked.tar.gz";
export const BUNDLED_SCIENCE_ARCHIVE_SHA256 =
	"f8da35f471e97e55043ee1e1d662bbceb9a74908dae38df8a397d779f844d2c7";
export const BUNDLED_SCIENCE_ARCHIVE_TAG = "drone-science-locked@1.1.0+370f8f33";
export const BUNDLED_CACHE_MARKER_FILE = ".drone-bundled-sha256";

/** 31 Apache-2.0 skills upgraded/added in Antigravity 1.1.0 parity (9 new + 22 upgraded). */
export const BUNDLED_SCIENCE_PARITY_SKILLS: ReadonlySet<string> = new Set([
	"alphagenome_atlas_website_links",
	"alphagenome_model",
	"alphagenome_variant_impact_score",
	"citation_check_viewer",
	"citation_checker",
	"clinical_trials_database",
	"clinvar_database",
	"curated_dataset_viewer",
	"dataset_curator",
	"dbsnp_database",
	"embl_ebi_ols",
	"encode_ccres_database",
	"ensembl_database",
	"gnomad_database",
	"gtex_database",
	"jaspar_database",
	"literature_search_arxiv",
	"literature_search_biorxiv",
	"literature_search_europepmc",
	"literature_search_openalex",
	"map_ncbi_taxonomy",
	"map_uberon",
	"openfda_database",
	"opentargets_database",
	"paper_finder",
	"paper_processing",
	"pubmed_database",
	"quickgo_database",
	"ucsc_conservation_and_tfbs",
	"unibind_database",
	"uv",
]);

export type SciencePackSourceOrigin = ResourceSourceOrigin;

const bundledCacheRef: {
	skills: ReadonlyMap<string, readonly SafeSourceFile[]> | null;
} = { skills: null };

function isRegularNonSymlinkFile(filePath: string): boolean {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	return Boolean(st && !st.isSymbolicLink() && st.isFile());
}

/** Resolves the bundled science archive path for both source tree and packaged nsh-host layouts. */
export function resolveBundledScienceArchivePath(moduleUrl = import.meta.url): string | null {
	const baseDir = dirname(fileURLToPath(moduleUrl));
	const candidates = [
		resolve(baseDir, "../../assets", BUNDLED_SCIENCE_ARCHIVE_FILENAME),
		resolve(baseDir, "assets", BUNDLED_SCIENCE_ARCHIVE_FILENAME),
		resolve(baseDir, "../assets", BUNDLED_SCIENCE_ARCHIVE_FILENAME),
	];
	for (const candidate of candidates) {
		if (isRegularNonSymlinkFile(candidate)) return candidate;
	}
	return null;
}

/** Loads and SHA-256-verifies Drone's built-in locked science skills archive (45 skills, zero credentials). */
export function loadBundledScienceSkills(): ReadonlyMap<string, readonly SafeSourceFile[]> {
	if (bundledCacheRef.skills) return bundledCacheRef.skills;
	const archivePath = resolveBundledScienceArchivePath();
	if (!archivePath) {
		throw new NshHostError(
			"INVALID_MANIFEST",
			`Bundled science skills archive missing: ${BUNDLED_SCIENCE_ARCHIVE_FILENAME}`,
		);
	}
	const buf = readFileSync(archivePath);
	const actualSha = createHash("sha256").update(buf).digest("hex");
	if (actualSha !== BUNDLED_SCIENCE_ARCHIVE_SHA256) {
		throw new NshHostError(
			"INTEGRITY_MISMATCH",
			`Bundled science archive SHA-256 mismatch (expected ${BUNDLED_SCIENCE_ARCHIVE_SHA256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
		);
	}
	const extracted = extractSkillsFromTarGz(buf);
	const safe = new Map<string, readonly SafeSourceFile[]>();
	for (const [skillId, files] of extracted) {
		if (!isIsolatedCredentialSkill(skillId)) safe.set(skillId, files);
	}
	bundledCacheRef.skills = safe;
	return safe;
}

/** Checks if a baseline cache directory carries stale legacy 370f8f33 skills without the 1.1.0 marker. */
export function hasStaleLegacyBaselineCache(cacheDir: string, pack: SciencePackDefinition): boolean {
	if (!pack.skills.some((id) => BUNDLED_SCIENCE_PARITY_SKILLS.has(id))) return false;
	const markerPath = join(cacheDir, BUNDLED_CACHE_MARKER_FILE);
	if (isRegularNonSymlinkFile(markerPath)) {
		try {
			if (readFileSync(markerPath, "utf8").trim() === BUNDLED_SCIENCE_ARCHIVE_SHA256) return false;
		} catch {
			return true;
		}
	}
	const skillsDir = join(cacheDir, "skills");
	const legacyMarker = lstatSync(join(skillsDir, "alphagenome_single_variant_analysis"), {
		throwIfNoEntry: false,
	});
	if (legacyMarker?.isDirectory()) return true;
	const hasAnyCached = pack.skills.some((id) => isRegularNonSymlinkFile(join(skillsDir, id, "SKILL.md")));
	const missingAny = pack.skills.some((id) => !isRegularNonSymlinkFile(join(skillsDir, id, "SKILL.md")));
	return hasAnyCached && missingAny;
}

/** Resolves a skill from local AG (when preferred) or Drone's SHA-256-locked bundled archive. */
export async function resolveBaselineSkillFromLocalOrBundled(
	skillId: string,
	options: { readonly localPluginRoots?: readonly string[]; readonly preferLocalUpgrade?: boolean },
): Promise<{
	readonly files: readonly SafeSourceFile[];
	readonly origin: "local_ag" | "drone_bundled";
} | null> {
	if (options.preferLocalUpgrade !== false) {
		const localFiles = await readLocalScienceSkill(skillId, options.localPluginRoots);
		if (localFiles) return { files: localFiles, origin: "local_ag" };
	}
	const bundled = loadBundledScienceSkills().get(skillId);
	if (bundled) return { files: bundled, origin: "drone_bundled" };
	if (options.preferLocalUpgrade === false) {
		const localFiles = await readLocalScienceSkill(skillId, options.localPluginRoots);
		if (localFiles) return { files: localFiles, origin: "local_ag" };
	}
	return null;
}

const SCIENCE_CACHE_DIR_RE = /^science-skills-(?:370f8f33|[0-9a-f]{40})$/u;
const MAX_SCIENCE_CACHE_DIRS = 2;

export const resolveScienceCacheDir = (
	agentDir: string,
	commitSha = SCIENCE_SKILLS_BASELINE_COMMIT,
): string =>
	join(agentDir, "drone", "plugins", "cache", `science-skills-${assertValidScienceCommit(commitSha)}`);

type RealpathLike = (path: string) => string;
const defaultRealpath: RealpathLike = (p) => (realpathSync.native ?? realpathSync)(p);

function realpathIfExists(path: string, realpathFn: RealpathLike = defaultRealpath): string | null {
	try {
		return realpathFn(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
		throw err;
	}
}

export async function pruneOldScienceCacheDirs(
	agentDir: string,
	activeCommit: string,
	realpathFn: RealpathLike = defaultRealpath,
): Promise<void> {
	const cacheParent = join(agentDir, "drone", "plugins", "cache");
	const parentSt = lstatSync(cacheParent, { throwIfNoEntry: false });
	if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) return;
	await assertNoSymlinkAncestors(cacheParent);
	const realParent = realpathIfExists(cacheParent, realpathFn);
	if (!realParent) return;
	const activeName = `science-skills-${activeCommit}`;
	const others: Array<{ name: string; mtimeMs: number }> = [];
	for (const name of await readdir(cacheParent).catch(() => [] as string[])) {
		if (name === activeName || !SCIENCE_CACHE_DIR_RE.test(name)) continue;
		const st = lstatSync(join(cacheParent, name), { throwIfNoEntry: false });
		if (st && !st.isSymbolicLink() && st.isDirectory()) others.push({ name, mtimeMs: st.mtimeMs });
	}
	others.sort((a, b) => b.mtimeMs - a.mtimeMs);
	for (const stale of others.slice(MAX_SCIENCE_CACHE_DIRS - 1)) {
		const stalePath = resolve(cacheParent, stale.name);
		const realStale = realpathIfExists(stalePath, realpathFn);
		if (realStale && isStrictlyInsideDir(realStale, realParent)) {
			await rm(stalePath, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

export async function writeBundledCacheMarker(cacheDir: string): Promise<void> {
	await mkdir(cacheDir, { recursive: true, mode: 0o700 });
	await writeFile(join(cacheDir, BUNDLED_CACHE_MARKER_FILE), `${BUNDLED_SCIENCE_ARCHIVE_SHA256}\n`, {
		mode: 0o600,
	});
}

export function summarizeSourceOrigin(origins: ReadonlySet<string>): SciencePackSourceOrigin {
	if (origins.size > 1) return "mixed";
	if (origins.has("local_ag")) return "local_ag";
	if (origins.has("drone_bundled")) return "drone_bundled";
	return "cached_upstream";
}

export async function collectBaselineSkillsFromLocalOrBundled(
	agentDir: string,
	cacheDir: string,
	skillIds: readonly string[],
	commitSha: string,
	options: {
		readonly localPluginRoots?: readonly string[];
		readonly preferLocalUpgrade?: boolean;
		readonly initialOrigins?: ReadonlySet<string>;
	},
	onSkillFiles: (skillId: string, files: readonly SafeSourceFile[]) => Promise<void>,
): Promise<SciencePackSourceOrigin> {
	const origins = new Set<string>(options.initialOrigins ?? []);
	for (const skillId of skillIds) {
		const hit = await resolveBaselineSkillFromLocalOrBundled(skillId, options);
		if (!hit) {
			throw new NshHostError("INVALID_MANIFEST", `Skill "${skillId}" not found in bundled or local sources`);
		}
		await onSkillFiles(skillId, hit.files);
		origins.add(hit.origin);
	}
	await writeBundledCacheMarker(cacheDir);
	await pruneOldScienceCacheDirs(agentDir, commitSha);
	return summarizeSourceOrigin(origins);
}

/** Distinguishes a cached skill copied from Drone's built-in bundle, local AG, or an upstream/custom cached copy. */
export function classifyCachedSkillOrigin(
	cacheDir: string,
	skillId: string,
	commitSha: string = SCIENCE_SKILLS_BASELINE_COMMIT,
	localPluginRoots?: readonly string[],
): SciencePackSourceOrigin {
	if (commitSha !== SCIENCE_SKILLS_BASELINE_COMMIT) return "cached_upstream";
	const mdPath = join(cacheDir, "skills", skillId, "SKILL.md");
	if (!isRegularNonSymlinkFile(mdPath)) return "cached_upstream";
	let cachedBytes: Buffer;
	try {
		cachedBytes = readFileSync(mdPath);
	} catch {
		return "cached_upstream";
	}
	if (localPluginRoots?.length) {
		for (const root of localPluginRoots) {
			const localMd = join(root, "skills", skillId, "SKILL.md");
			if (!isRegularNonSymlinkFile(localMd)) continue;
			try {
				if (cachedBytes.equals(readFileSync(localMd))) return "local_ag";
			} catch {
				// Ignore unreadable local root and continue checking bundled/upstream.
			}
		}
	}
	try {
		const bundledMd = loadBundledScienceSkills()
			.get(skillId)
			?.find((f) => f.relativePath === "SKILL.md");
		if (bundledMd && cachedBytes.equals(bundledMd.content)) return "drone_bundled";
	} catch {
		// Fall through to cached_upstream when bundled archive is unavailable.
	}
	return "cached_upstream";
}

/** Summarizes the honest effective source, digest, and origin for proposal cards and telemetry. */
export function describePackEffectiveSource(
	pack: SciencePackDefinition,
	localPluginRoots: readonly string[] = getDefaultLocalSciencePluginRoots(),
	opts?: { readonly agentDir?: string; readonly commitSha?: string },
): {
	readonly sourceRepo: string;
	readonly sourceOrigin: SciencePackSourceOrigin;
	readonly bundleSha256: string;
} {
	const shortSha = BUNDLED_SCIENCE_ARCHIVE_SHA256.slice(0, 12);
	if (pack.skills.length === 0) {
		return { sourceRepo: pack.sourceDisplay, sourceOrigin: "drone_bundled", bundleSha256: shortSha };
	}
	const commitSha = opts?.commitSha ?? SCIENCE_SKILLS_BASELINE_COMMIT;
	const cacheDir = opts?.agentDir ? resolveScienceCacheDir(opts.agentDir, commitSha) : null;
	const cacheFresh = cacheDir ? !hasStaleLegacyBaselineCache(cacheDir, pack) : false;
	const origins = new Set<SciencePackSourceOrigin>();
	for (const id of pack.skills) {
		if (cacheFresh && cacheDir && isRegularNonSymlinkFile(join(cacheDir, "skills", id, "SKILL.md"))) {
			origins.add(classifyCachedSkillOrigin(cacheDir, id, commitSha, localPluginRoots));
			continue;
		}
		const hasLocal = localPluginRoots.some((root) =>
			isRegularNonSymlinkFile(join(root, "skills", id, "SKILL.md")),
		);
		origins.add(hasLocal ? "local_ag" : "drone_bundled");
	}
	const sourceOrigin = summarizeSourceOrigin(origins);
	if (sourceOrigin === "local_ag") {
		return { sourceRepo: `本机 Antigravity (${SCIENCE_SKILLS_REPO})`, sourceOrigin, bundleSha256: shortSha };
	}
	if (sourceOrigin === "cached_upstream") {
		return {
			sourceRepo: `${SCIENCE_SKILLS_REPO} (${SCIENCE_SKILLS_BASELINE_COMMIT}) · 本地缓存复用`,
			sourceOrigin,
			bundleSha256: shortSha,
		};
	}
	if (sourceOrigin === "mixed") {
		return {
			sourceRepo: `${SCIENCE_SKILLS_REPO} (${SCIENCE_SKILLS_BASELINE_COMMIT}) + 本机 Antigravity / 缓存 / Drone 锁定包 (${shortSha})`,
			sourceOrigin,
			bundleSha256: shortSha,
		};
	}
	return {
		sourceRepo: `${SCIENCE_SKILLS_REPO} (${SCIENCE_SKILLS_BASELINE_COMMIT}) + Drone 内置锁定包 (${shortSha})`,
		sourceOrigin: "drone_bundled",
		bundleSha256: shortSha,
	};
}
