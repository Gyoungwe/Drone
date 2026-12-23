import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const POSITIVE_DECIMAL_INT_RE = /^[1-9]\d*$/;
export const MAX_NSH_BUILD_NUMBER = 0xffffffff;

export function nshRepoDeclaresUpdater(nshRepo) {
	const cfgPath = join(nshRepo, "nsh.json");
	if (!existsSync(cfgPath)) return false;
	const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
	return Boolean(parsed && typeof parsed === "object" && parsed.updater);
}

/**
 * Verifies the packaged `assets/nsh-updater.json`. When `expectedBuildNumber` is given,
 * `parsed.build` MUST be present and strictly equal to `expectedBuildNumber`.
 */
export function assertPackagedUpdaterConfig(nshDir, label, expectedBuildNumber) {
	const assetsDir = join(nshDir, "assets");
	const configPath = join(assetsDir, "nsh-updater.json");
	if (!existsSync(configPath)) {
		throw new Error(`Missing embedded ${label} updater config: ${configPath}`);
	}
	const assetsStat = lstatSync(assetsDir);
	const st = lstatSync(configPath);
	if (
		assetsStat.isSymbolicLink() ||
		!assetsStat.isDirectory() ||
		st.isSymbolicLink() ||
		!st.isFile() ||
		st.size <= 0
	) {
		throw new Error(`Invalid embedded ${label} updater config: ${configPath}`);
	}
	const parsed = JSON.parse(readFileSync(configPath, "utf8"));
	const roots = parsed?.packages?.roots;
	if (
		parsed?.id !== "ai.drone.desktop" ||
		!Array.isArray(roots) ||
		roots.length === 0 ||
		!roots.every((r) => typeof r === "string" && r.trim() !== "")
	) {
		throw new Error(`Invalid embedded ${label} updater config schema: ${configPath}`);
	}
	if (expectedBuildNumber !== undefined) {
		if (!Number.isSafeInteger(parsed.build) || parsed.build !== expectedBuildNumber) {
			throw new Error(
				`Embedded ${label} updater config build mismatch: expected ${expectedBuildNumber}, got ${String(parsed.build)}`,
			);
		}
	}
}

/**
 * Creates an isolated staging copy of `nshRepo` inside `tmpWork` with only `nsh.json`
 * replaced so the original source checkout is never mutated even on SIGKILL.
 */
export function stageNshRepoWithBuildNumber(nshRepo, tmpWork, buildNumber) {
	if (buildNumber === undefined) return nshRepo;
	const cfgPath = join(nshRepo, "nsh.json");
	if (!existsSync(cfgPath)) throw new Error(`Missing nsh.json for --build-number: ${cfgPath}`);
	const st = lstatSync(cfgPath);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`nsh.json must be a non-symlink regular file: ${cfgPath}`);
	}
	const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Invalid nsh.json object: ${cfgPath}`);
	}
	const stagedRepo = join(tmpWork, "nsh-repo-staged");
	mkdirSync(stagedRepo, { recursive: true, mode: 0o700 });
	for (const entry of readdirSync(nshRepo, { withFileTypes: true })) {
		if (entry.name === "nsh.json") continue;
		const src = resolve(nshRepo, entry.name);
		const dest = join(stagedRepo, entry.name);
		const linkType = entry.isDirectory() ? (process.platform === "win32" ? "junction" : "dir") : "file";
		symlinkSync(src, dest, linkType);
	}
	writeFileSync(
		join(stagedRepo, "nsh.json"),
		`${JSON.stringify({ ...parsed, build: buildNumber }, null, 2)}\n`,
		"utf8",
	);
	return stagedRepo;
}
