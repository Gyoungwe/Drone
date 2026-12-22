import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { computeSha256Hex, constantTimeHexEqual, MAX_UI_BUNDLE_BYTES } from "./nsh-updater-crypto";

export const DRONE_APP_ID = "ai.drone.desktop";
export const NSH_UPDATER_CONFIG_FILENAME = "nsh-updater.json";
export const UPDATES_SUBDIR = "updates";
export const NEXT_NSHPKG_FILENAME = "next.nshpkg";

const MAX_UPDATER_CONFIG_BYTES = 256 * 1024;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const APP_BUNDLE_CONTENTS_RE = /\.app[\\/]contents(?:[\\/]|$)/i;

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
}

function hasAsciiControl(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function isSafeAbsoluteBase(
	raw: string | undefined,
	platform: NodeJS.Platform = process.platform,
): raw is string {
	if (typeof raw !== "string") return false;
	const trimmed = raw.trim();
	if (!trimmed || trimmed !== raw || hasAsciiControl(trimmed)) return false;
	if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return false;
	if (trimmed.split(/[\\/]/).some((seg) => seg === "..")) return false;
	if (platform === "win32") return WINDOWS_DRIVE_RE.test(trimmed) || isAbsolute(trimmed);
	return trimmed.startsWith("/") && !WINDOWS_DRIVE_RE.test(trimmed);
}

function lstatOrNull(targetPath: string): ReturnType<typeof lstatSync> | null {
	try {
		return lstatSync(targetPath);
	} catch (error) {
		if ((error as { code?: unknown })?.code === "ENOENT") return null;
		throw error;
	}
}

function isRegularNonSymlink(targetPath: string, kind: "file" | "dir"): boolean {
	try {
		const st = lstatSync(targetPath);
		return !st.isSymbolicLink() && (kind === "file" ? st.isFile() : st.isDirectory());
	} catch {
		return false;
	}
}

/**
 * Read-only check verifying that the running shell embeds a valid `assets/nsh-updater.json`
 * trusting at least one root key for `ai.drone.desktop`.
 */
export function hasEmbeddedNshPkgTrust(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const rawUiDir = env.DRONE_NSH_UI_DIR?.trim();
	if (!isSafeAbsoluteBase(rawUiDir, platform)) return false;
	const uiDir = resolve(rawUiDir);
	const assetsDir = join(uiDir, "assets");
	const configPath = join(assetsDir, NSH_UPDATER_CONFIG_FILENAME);
	if (!isRegularNonSymlink(uiDir, "dir") || !isRegularNonSymlink(assetsDir, "dir")) return false;
	if (!isRegularNonSymlink(configPath, "file")) return false;
	let fd: number | null = null;
	try {
		const realUiDir = realpathSync(uiDir);
		const realConfigPath = realpathSync(configPath);
		if (!realConfigPath.startsWith(`${realUiDir}${sep}`)) return false;
		fd = openSync(realConfigPath, "r");
		const st = fstatSync(fd);
		if (!st.isFile() || st.size <= 0 || st.size > MAX_UPDATER_CONFIG_BYTES) return false;
		const parsed = JSON.parse(readFileSync(fd, "utf8")) as {
			id?: unknown;
			packages?: { roots?: unknown };
		};
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		if (parsed.id !== DRONE_APP_ID) return false;
		const roots = parsed.packages?.roots;
		return (
			Array.isArray(roots) && roots.length > 0 && roots.every((r) => typeof r === "string" && r.trim() !== "")
		);
	} catch {
		return false;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error on read-only check.
			}
		}
	}
}

export function resolveNshPkgBaseDir(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	const raw =
		platform === "darwin"
			? env.HOME?.trim()
			: platform === "win32"
				? env.APPDATA?.trim()
				: platform === "linux"
					? env.XDG_DATA_HOME?.trim() || env.HOME?.trim()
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
	if (platform === "darwin") {
		return join(
			baseDir,
			"Library",
			"Application Support",
			DRONE_APP_ID,
			UPDATES_SUBDIR,
			NEXT_NSHPKG_FILENAME,
		);
	}
	if (platform === "win32") {
		return join(baseDir, DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	}
	if (platform === "linux") {
		if (env.XDG_DATA_HOME?.trim()) {
			return join(baseDir, DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
		}
		return join(baseDir, ".local", "share", DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	}
	return null;
}

function ensureDirOrCreate(dirPath: string, mode: number, recursive = false): void {
	const st = lstatOrNull(dirPath);
	if (st) {
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new Error(`Refusing symlink or non-directory in .nshpkg path: ${dirPath}`);
		}
		return;
	}
	mkdirSync(dirPath, { recursive, mode });
	if (!isRegularNonSymlink(dirPath, "dir")) {
		throw new Error(`Refusing symlink or non-directory in .nshpkg path: ${dirPath}`);
	}
}

function assertNotInsideAppOrUiDir(realUpdatesDir: string, forbiddenUiDir?: string): void {
	if (APP_BUNDLE_CONTENTS_RE.test(realUpdatesDir)) {
		throw new Error(`Refusing .nshpkg write inside app bundle: ${realUpdatesDir}`);
	}
	const rawUi = forbiddenUiDir?.trim();
	if (!rawUi) return;
	let realUi: string;
	try {
		realUi = realpathSync(resolve(rawUi));
	} catch {
		return;
	}
	if (realUpdatesDir === realUi || realUpdatesDir.startsWith(`${realUi}${sep}`)) {
		throw new Error(`Refusing .nshpkg write inside DRONE_NSH_UI_DIR: ${realUpdatesDir}`);
	}
}

function assertSafeTargetDirChain(
	updatesDir: string,
	platform: NodeJS.Platform,
	baseDir?: string,
	forbiddenUiDir?: string,
): string {
	const appDir = dirname(updatesDir);
	const supportParent = dirname(appDir);
	if (baseDir !== undefined) {
		if (!isSafeAbsoluteBase(baseDir, platform)) {
			throw new Error(`Unsafe base directory for ${NEXT_NSHPKG_FILENAME}`);
		}
		const resolvedBase = resolve(baseDir);
		const rel = relative(resolvedBase, updatesDir);
		if (!rel || isAbsolute(rel) || rel.startsWith("..") || rel.split(sep).includes("..")) {
			throw new Error(`Target updates directory escapes baseDir: ${updatesDir}`);
		}
		ensureDirOrCreate(resolvedBase, 0o700, true);
		let current = resolvedBase;
		for (const seg of rel.split(sep)) {
			current = join(current, seg);
			ensureDirOrCreate(current, current === updatesDir ? 0o700 : 0o755);
		}
	} else {
		ensureDirOrCreate(supportParent, 0o755, true);
		ensureDirOrCreate(appDir, 0o700);
		ensureDirOrCreate(updatesDir, 0o700);
	}
	if (platform !== "win32") chmodSync(updatesDir, 0o700);
	const realUpdatesDir = realpathSync(updatesDir);
	assertNotInsideAppOrUiDir(realUpdatesDir, forbiddenUiDir);
	return realUpdatesDir;
}

function assertTargetFileNotSymlink(targetPath: string): void {
	const existing = lstatOrNull(targetPath);
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw new Error(`Refusing symlink or non-regular target file: ${targetPath}`);
	}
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
	const appDir = dirname(updatesDir);
	if (
		basename(resolvedTarget) !== NEXT_NSHPKG_FILENAME ||
		basename(updatesDir) !== UPDATES_SUBDIR ||
		basename(appDir) !== DRONE_APP_ID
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
		closeSync(fd);
		fd = null;
		assertTargetFileNotSymlink(finalTarget);
		renameSync(tmpPath, finalTarget);
		return {
			applied: true,
			targetPath: resolvedTarget,
			sha256: actualSha256,
			bytes: pkgBuffer.byteLength,
		};
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error during failure cleanup.
			}
		}
		if (lstatOrNull(tmpPath) !== null) {
			try {
				rmSync(tmpPath, { force: true });
			} catch {
				// Ignore temp cleanup error.
			}
		}
	}
}

/**
 * Best-effort rollback cleanup removing a just-staged `next.nshpkg` only if it is still
 * a non-symlink regular file whose SHA-256 matches `expectedSha256`.
 */
export function removeStagedUiNshPackage(targetPath: string, expectedSha256: string): void {
	try {
		const st = lstatOrNull(targetPath);
		if (!st || st.isSymbolicLink() || !st.isFile()) return;
		const actual = computeSha256Hex(readFileSync(targetPath));
		if (constantTimeHexEqual(actual, expectedSha256)) {
			rmSync(targetPath, { force: true });
		}
	} catch {
		// Best-effort rollback cleanup only.
	}
}
