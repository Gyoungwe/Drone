import { randomBytes } from "node:crypto";
import {
	closeSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix, resolve, sep, win32 } from "node:path";
import {
	computeSha256Hex,
	constantTimeHexEqual,
	MAX_UI_BUILD,
	MAX_UI_BUNDLE_BYTES,
} from "./nsh-updater-crypto";
import {
	assertSafeTargetDirChain,
	assertTargetFileNotSymlink,
	closeQuietly,
	DRONE_APP_ID,
	inspectExistingPathChain,
	isRegularNonSymlink,
	isSafeAbsoluteBase,
	lstatOrNull,
	NEXT_NSHPKG_FILENAME,
	OPEN_READ_NOFOLLOW,
	type StagedFileIdentity,
	sameFileIdentity,
	UPDATES_SUBDIR,
} from "./nsh-updater-nshpkg-paths";

export { DRONE_APP_ID, NEXT_NSHPKG_FILENAME, type StagedFileIdentity, UPDATES_SUBDIR };
export const NSH_UPDATER_CONFIG_FILENAME = "nsh-updater.json";

const MAX_UPDATER_CONFIG_BYTES = 256 * 1024;

export interface ApplyUiNshPackageParams {
	readonly pkgBuffer: Uint8Array;
	readonly expectedSha256: string;
	readonly expectedBytes?: number;
	readonly targetNextPath: string;
	readonly baseDir?: string;
	readonly forbiddenUiDir?: string;
}

export interface ApplyUiNshPackageResult {
	readonly applied: true;
	readonly targetPath: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly stagedIdentity: StagedFileIdentity;
}

interface EmbeddedUpdaterConfig {
	readonly id?: unknown;
	readonly build?: unknown;
	readonly packages?: { readonly roots?: unknown };
}

function readEmbeddedUpdaterConfig(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): EmbeddedUpdaterConfig | null {
	const rawUiDir = env.DRONE_NSH_UI_DIR;
	if (!isSafeAbsoluteBase(rawUiDir, platform)) return null;
	const uiDir = resolve(rawUiDir);
	const assetsDir = join(uiDir, "assets");
	const configPath = join(assetsDir, NSH_UPDATER_CONFIG_FILENAME);
	let fd: number | null = null;
	try {
		const chain = inspectExistingPathChain(configPath, platform);
		if (chain.missingSegments.length > 0) return null;
		if (!isRegularNonSymlink(uiDir, "dir") || !isRegularNonSymlink(assetsDir, "dir")) return null;
		const preStat = lstatSync(configPath);
		if (preStat.isSymbolicLink() || !preStat.isFile()) return null;
		if (preStat.size <= 0 || preStat.size > MAX_UPDATER_CONFIG_BYTES) return null;
		const realUiDir = realpathSync(uiDir);
		const realConfigPath = realpathSync(configPath);
		if (!realConfigPath.startsWith(`${realUiDir}${sep}`)) return null;
		fd = openSync(configPath, OPEN_READ_NOFOLLOW);
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || fdStat.size <= 0 || fdStat.size > MAX_UPDATER_CONFIG_BYTES) return null;
		if (!sameFileIdentity(preStat, fdStat)) return null;
		const parsed = JSON.parse(readFileSync(fd, "utf8")) as EmbeddedUpdaterConfig;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		if (parsed.id !== DRONE_APP_ID) return null;
		return parsed;
	} catch {
		return null;
	} finally {
		closeQuietly(fd);
	}
}

/**
 * Read-only check verifying that the running shell embeds a valid `assets/nsh-updater.json`
 * trusting at least one root key for `ai.drone.desktop`, using symlink-safe ancestor checks,
 * `O_NOFOLLOW`, and `(dev, ino)` verification before reading.
 */
export function hasEmbeddedNshPkgTrust(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const parsed = readEmbeddedUpdaterConfig(env, platform);
	if (!parsed) return false;
	const roots = parsed.packages?.roots;
	return (
		Array.isArray(roots) && roots.length > 0 && roots.every((r) => typeof r === "string" && r.trim() !== "")
	);
}

/**
 * Reads the embedded positive u32 `build` number from `DRONE_NSH_UI_DIR/assets/nsh-updater.json`
 * using the same symlink-safe `O_NOFOLLOW` + `(dev, ino)` verification. Returns `0` if absent/invalid.
 */
export function readEmbeddedShellBuildNumber(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): number {
	const parsed = readEmbeddedUpdaterConfig(env, platform);
	if (!parsed) return 0;
	const build = parsed.build;
	return typeof build === "number" && Number.isSafeInteger(build) && build > 0 && build <= MAX_UI_BUILD
		? build
		: 0;
}

export function resolveNshPkgBaseDir(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	const raw =
		platform === "darwin"
			? env.HOME
			: platform === "win32"
				? env.APPDATA
				: platform === "linux"
					? env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME !== ""
						? env.XDG_DATA_HOME
						: env.HOME
					: undefined;
	return isSafeAbsoluteBase(raw, platform) ? raw : null;
}

/**
 * Resolves the exact `updates/next.nshpkg` location read by `nsh_engine::updates::launch`
 * without touching `.app/Contents/Resources/nsh` or Windows installation directories.
 */
export function resolveNshPkgNextPath(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	const baseDir = resolveNshPkgBaseDir(env, platform);
	if (!baseDir) return null;
	const joinPath = platform === "win32" ? win32.join : posix.join;
	if (platform === "darwin") {
		return joinPath(
			baseDir,
			"Library",
			"Application Support",
			DRONE_APP_ID,
			UPDATES_SUBDIR,
			NEXT_NSHPKG_FILENAME,
		);
	}
	if (platform === "win32") {
		return joinPath(baseDir, DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	}
	if (platform === "linux") {
		if (env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME !== "") {
			return joinPath(baseDir, DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
		}
		return joinPath(baseDir, ".local", "share", DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	}
	return null;
}

/**
 * Verifies SHA-256 and atomically writes `next.nshpkg` via a mode-`0600` temp file +
 * `fsync` + `renameSync` inside `<support_dir>/ai.drone.desktop/updates/`.
 */
export function applyUiNshPackageUpdate(
	params: ApplyUiNshPackageParams,
	platform: NodeJS.Platform = process.platform,
): ApplyUiNshPackageResult {
	const { pkgBuffer, expectedSha256, expectedBytes, targetNextPath, baseDir, forbiddenUiDir } = params;
	if (!isSafeAbsoluteBase(targetNextPath, platform)) {
		throw new Error(`Unsafe target path for ${NEXT_NSHPKG_FILENAME}`);
	}
	const resolvedTarget = resolve(targetNextPath);
	const updatesDir = dirname(resolvedTarget);
	if (
		basename(resolvedTarget) !== NEXT_NSHPKG_FILENAME ||
		basename(updatesDir) !== UPDATES_SUBDIR ||
		basename(dirname(updatesDir)) !== DRONE_APP_ID
	) {
		throw new Error(`Unsafe target path for ${NEXT_NSHPKG_FILENAME}`);
	}
	if (pkgBuffer.byteLength <= 0 || pkgBuffer.byteLength > MAX_UI_BUNDLE_BYTES) {
		throw new Error(`UI .nshpkg size out of bounds: ${pkgBuffer.byteLength}`);
	}
	if (
		expectedBytes !== undefined &&
		(!Number.isSafeInteger(expectedBytes) || pkgBuffer.byteLength !== expectedBytes)
	) {
		throw new Error(
			`UI .nshpkg size mismatch: expected ${String(expectedBytes)}, got ${pkgBuffer.byteLength}`,
		);
	}
	const actualSha256 = computeSha256Hex(pkgBuffer);
	if (!constantTimeHexEqual(actualSha256, expectedSha256)) {
		throw new Error("UI .nshpkg SHA-256 mismatch against signed manifest");
	}
	const realUpdatesDir = assertSafeTargetDirChain(updatesDir, platform, baseDir, forbiddenUiDir);
	const finalTarget = join(realUpdatesDir, NEXT_NSHPKG_FILENAME);
	assertTargetFileNotSymlink(finalTarget);

	const tmpPath = `${finalTarget}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
	let fd: number | null = null;
	try {
		fd = openSync(tmpPath, "wx", 0o600);
		writeFileSync(fd, pkgBuffer);
		fsyncSync(fd);
		const stagedStat = fstatSync(fd);
		closeSync(fd);
		fd = null;
		assertTargetFileNotSymlink(finalTarget);
		renameSync(tmpPath, finalTarget);
		return {
			applied: true,
			targetPath: finalTarget,
			sha256: actualSha256,
			bytes: pkgBuffer.byteLength,
			stagedIdentity: { dev: stagedStat.dev, ino: stagedStat.ino },
		};
	} finally {
		closeQuietly(fd);
		if (lstatOrNull(tmpPath) !== null) {
			try {
				rmSync(tmpPath, { force: true });
			} catch {
				// Ignore temp cleanup error.
			}
		}
	}
}

function restoreQuarantinedWithoutClobber(quarantinePath: string, targetPath: string): void {
	if (lstatOrNull(targetPath) !== null) return;
	try {
		linkSync(quarantinePath, targetPath);
		rmSync(quarantinePath, { force: true });
	} catch {
		// Leave quarantinePath intact rather than overwriting a concurrent entry.
	}
}

/**
 * Rollback cleanup removing a just-staged `next.nshpkg` only after atomically moving it
 * into a private quarantine name and proving exact `(dev, ino)` identity and SHA-256 match.
 */
export function removeStagedUiNshPackage(
	targetPath: string,
	expectedSha256: string,
	stagedIdentity: StagedFileIdentity,
): void {
	const quarantinePath = `${targetPath}.rollback-${process.pid}-${randomBytes(4).toString("hex")}`;
	let fd: number | null = null;
	try {
		const pre = lstatOrNull(targetPath);
		if (!pre || pre.isSymbolicLink() || !pre.isFile() || !sameFileIdentity(pre, stagedIdentity)) return;
		renameSync(targetPath, quarantinePath);
		const qStat = lstatOrNull(quarantinePath);
		if (!qStat || qStat.isSymbolicLink() || !qStat.isFile() || !sameFileIdentity(qStat, stagedIdentity)) {
			restoreQuarantinedWithoutClobber(quarantinePath, targetPath);
			return;
		}
		fd = openSync(quarantinePath, OPEN_READ_NOFOLLOW);
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || !sameFileIdentity(fdStat, stagedIdentity)) {
			closeQuietly(fd);
			fd = null;
			restoreQuarantinedWithoutClobber(quarantinePath, targetPath);
			return;
		}
		const actual = computeSha256Hex(readFileSync(fd));
		closeQuietly(fd);
		fd = null;
		if (constantTimeHexEqual(actual, expectedSha256)) {
			rmSync(quarantinePath, { force: true });
		} else {
			restoreQuarantinedWithoutClobber(quarantinePath, targetPath);
		}
	} catch {
		closeQuietly(fd);
		if (lstatOrNull(quarantinePath) !== null) restoreQuarantinedWithoutClobber(quarantinePath, targetPath);
	}
}
