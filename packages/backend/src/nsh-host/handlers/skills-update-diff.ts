import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { DroneSourceLockV1, NshHostContext, SkillUpdateDiffItem } from "../types";
import { NshHostError } from "../types";
import { assertNoSymlinkAncestors } from "./settings-guards";
import {
	assertSafeHttpsUrl,
	type FetchedSkillBundle,
	fetchRemoteSkillBundle,
	type SafeFetchOptions,
} from "./skills-fetch";
import { installBundleAtomically } from "./skills-install";
import { resolveInstallRoots } from "./skills-plugin-source";
import {
	assertSafeBundleRelativePath,
	buildDroneSourceLock,
	buildScriptsReview,
	DRONE_SOURCE_LOCK_FILENAME,
	scanBundleSecurity,
	sha256Hex,
} from "./skills-security";

const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MAX_DIFF_FILE_BYTES = 2 * 1024 * 1024;

export interface InstalledRepoSkillMeta {
	readonly slug: string;
	readonly scope: "global" | "project";
	readonly projectCwd?: string;
	readonly skillDir: string;
	readonly repo: string;
	readonly owner: string;
	readonly repoName: string;
	readonly ref: string;
	readonly subdirPath?: string;
	readonly sourceUrl: string;
	readonly installedCommit: string | null;
	readonly lock: DroneSourceLockV1;
}

function collectDiskFileHashes(
	rootDir: string,
	curDir = rootDir,
	out = new Map<string, string>(),
): Map<string, string> {
	const entries = readdirSync(curDir);
	for (const entry of entries) {
		const full = join(curDir, entry);
		const st = lstatSync(full, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink()) continue;
		if (st.isDirectory()) {
			collectDiskFileHashes(rootDir, full, out);
			continue;
		}
		if (!st.isFile() || st.size > MAX_DIFF_FILE_BYTES) continue;
		const rel = relative(rootDir, full).replaceAll("\\", "/");
		if (rel.toLowerCase() === DRONE_SOURCE_LOCK_FILENAME) continue;
		const fd = openSync(full, SAFE_READ_FLAGS);
		try {
			out.set(rel, sha256Hex(readFileSync(fd)));
		} finally {
			closeSync(fd);
		}
	}
	return out;
}

async function readExistingHashes(skillDir: string): Promise<Map<string, string>> {
	const st = lstatSync(skillDir, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return new Map();
	await assertNoSymlinkAncestors(skillDir);
	return collectDiskFileHashes(resolve(skillDir));
}

export function buildSkillUpdateSourceUrl(skill: InstalledRepoSkillMeta, targetCommit: string): string {
	if (skill.subdirPath && skill.subdirPath !== ".") {
		const safeSubdir = assertSafeBundleRelativePath(skill.subdirPath);
		const encodedSubdir = safeSubdir.split("/").map(encodeURIComponent).join("/");
		return `https://github.com/${skill.owner}/${skill.repoName}/tree/${targetCommit}/${encodedSubdir}`;
	}
	const parsedUrl = assertSafeHttpsUrl(skill.sourceUrl);
	const host = parsedUrl.hostname.toLowerCase();
	if (host !== "github.com" && host !== "raw.githubusercontent.com") {
		throw new NshHostError("SSRF_BLOCKED", `Refused non-GitHub skill source URL: ${parsedUrl.hostname}`);
	}
	return `https://github.com/${skill.owner}/${skill.repoName}/tree/${targetCommit}`;
}

export async function prepareSkillUpdate(
	skill: InstalledRepoSkillMeta,
	targetCommit: string,
	fetchOpts: SafeFetchOptions,
): Promise<{
	readonly bundle: FetchedSkillBundle;
	readonly diff: SkillUpdateDiffItem;
	readonly hasScripts: boolean;
}> {
	const source = buildSkillUpdateSourceUrl(skill, targetCommit);
	const bundle = await fetchRemoteSkillBundle(source, fetchOpts);
	const existingHashes = await readExistingHashes(skill.skillDir);
	const nextPaths = new Set<string>();
	let filesAdded = 0;
	let filesModified = 0;
	for (const f of bundle.files) {
		nextPaths.add(f.relativePath);
		const prevSha = existingHashes.get(f.relativePath);
		if (!prevSha) filesAdded += 1;
		else if (prevSha !== f.sha256) filesModified += 1;
	}
	let filesRemoved = 0;
	for (const prevPath of existingHashes.keys()) {
		if (!nextPaths.has(prevPath)) filesRemoved += 1;
	}
	const securityFindings = scanBundleSecurity(bundle.files);
	const blocked = securityFindings.some((f) => f.severity === "block");
	const { hasScripts, scriptsReview } = buildScriptsReview(bundle.files);
	const newScripts = scriptsReview.filter((s) => existingHashes.get(s.relativePath) !== s.sha256);
	const diff: SkillUpdateDiffItem = {
		id: skill.slug,
		repo: skill.repo,
		oldCommit: skill.installedCommit,
		newCommit: bundle.commitSha ?? targetCommit,
		filesAdded,
		filesModified,
		filesRemoved,
		newScripts,
		securityFindings,
		blocked,
	};
	return { bundle, diff, hasScripts };
}

export async function applyPreparedSkillUpdate(params: {
	readonly ctx: NshHostContext;
	readonly skill: InstalledRepoSkillMeta;
	readonly bundle: FetchedSkillBundle;
	readonly hasScripts: boolean;
	readonly targetCommit: string;
	readonly etag?: string;
}): Promise<void> {
	const { ctx, skill, bundle, hasScripts, targetCommit, etag } = params;
	const { baseRoot, skillsRoot } = await resolveInstallRoots(ctx, skill.scope, skill.projectCwd);
	const nowIso = new Date().toISOString();
	const baseLock = buildDroneSourceLock({
		sourceId: skill.lock.sourceId,
		sourceRepo: bundle.sourceRepo ?? skill.repo,
		sourceUrl: bundle.sourceUrl,
		ref: skill.ref,
		subdirPath: bundle.subdirPath || skill.subdirPath,
		commitSha: bundle.commitSha ?? targetCommit,
		slug: skill.slug,
		installedAt: skill.lock.installedAt || nowIso,
		importedAt: skill.lock.importedAt || nowIso,
		scannedAt: nowIso,
		hasScripts,
		license: skill.lock.license,
		files: bundle.files,
	});
	const lock: DroneSourceLockV1 = {
		...baseLock,
		updatedAt: nowIso,
		lastCheckedAt: nowIso,
		...(etag ? { etag } : skill.lock.etag ? { etag: skill.lock.etag } : {}),
	};
	await installBundleAtomically({
		baseRoot,
		skillsRoot,
		slug: skill.slug,
		files: bundle.files,
		lock,
		overwrite: true,
	});
}
