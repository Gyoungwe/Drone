import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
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
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { computeSha256Hex, constantTimeHexEqual, MAX_UI_BUNDLE_BYTES } from "./nsh-updater-crypto";

export const DRONE_APP_ID = "ai.drone.desktop";
export const NSH_UPDATER_CONFIG_FILENAME = "nsh-updater.json";
export const UPDATES_SUBDIR = "updates";
export const NEXT_NSHPKG_FILENAME = "next.nshpkg";

const MAX_UPDATER_CONFIG_BYTES = 256 * 1024;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

export interface ApplyUiNshPackageParams {
	readonly pkgBuffer: Uint8Array;
	readonly expectedSha256: string;
	readonly targetNextPath: string;
}

export interface ApplyUiNshPackageResult {
	readonly applied: true;
	readonly targetPath: string;
	readonly sha256: string;
	readonly bytes: number;
}

function isSafeAbsoluteBase(raw: string | undefined): raw is string {
	const trimmed = raw?.trim() ?? "";
	if (!trimmed || trimmed.includes("\0") || trimmed.includes("\r") || trimmed.includes("\n")) return false;
	if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return false;
	if (trimmed.split(/[\\/]/).some((seg) => seg === "..")) return false;
	return isAbsolute(trimmed) || WINDOWS_DRIVE_RE.test(trimmed);
}

function isRegularNonSymlinkFile(filePath: string): boolean {
	try {
		const st = lstatSync(filePath);
		return !st.isSymbolicLink() && st.isFile();
	} catch {
		return false;
	}
}

function isRegularNonSymlinkDir(dirPath: string): boolean {
	try {
		const st = lstatSync(dirPath);
		return !st.isSymbolicLink() && st.isDirectory();
	} catch {
		return false;
	}
}

/**
 * Read-only check verifying that the running shell embeds a valid `assets/nsh-updater.json`
 * trusting at least one root key for `ai.drone.desktop`.
 */
export function hasEmbeddedNshPkgTrust(env: NodeJS.ProcessEnv = process.env): boolean {
	const rawUiDir = env.DRONE_NSH_UI_DIR?.trim();
	if (!isSafeAbsoluteBase(rawUiDir)) return false;
	const uiDir = resolve(rawUiDir);
	const assetsDir = join(uiDir, "assets");
	const configPath = join(assetsDir, NSH_UPDATER_CONFIG_FILENAME);
	if (!isRegularNonSymlinkDir(uiDir) || !isRegularNonSymlinkDir(assetsDir)) return false;
	if (!isRegularNonSymlinkFile(configPath)) return false;
	try {
		const realUiDir = realpathSync(uiDir);
		const realConfigPath = realpathSync(configPath);
		if (!realConfigPath.startsWith(`${realUiDir}${sep}`)) return false;
		const st = lstatSync(configPath);
		if (st.size <= 0 || st.size > MAX_UPDATER_CONFIG_BYTES) return false;
		const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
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
	}
}

/**
 * Resolves the exact `updates/next.nshpkg` location read by `nsh_engine::updates::launch`
 * without touching `.app/Contents/Resources/nsh` or Windows installation directories.
 */
export function resolveNshPkgNextPath(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (platform === "darwin") {
		const home = env.HOME?.trim();
		if (!isSafeAbsoluteBase(home)) return null;
		return join(home, "Library", "Application Support", DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	}
	if (platform === "win32") {
		const appData = env.APPDATA?.trim();
		if (!isSafeAbsoluteBase(appData)) return null;
		return join(appData, DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	}
	if (platform === "linux") {
		const xdg = env.XDG_DATA_HOME?.trim();
		if (xdg) {
			if (!isSafeAbsoluteBase(xdg)) return null;
			return join(xdg, DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
		}
		const home = env.HOME?.trim();
		if (!isSafeAbsoluteBase(home)) return null;
		return join(home, ".local", "share", DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	}
	return null;
}

function assertSafeTargetDir(updatesDir: string, platform: NodeJS.Platform): void {
	const appDir = dirname(updatesDir);
	if (existsSync(appDir) && !isRegularNonSymlinkDir(appDir)) {
		throw new Error(`Refusing symlink or non-directory app support dir: ${appDir}`);
	}
	mkdirSync(updatesDir, { recursive: true, mode: 0o700 });
	if (!isRegularNonSymlinkDir(updatesDir)) {
		throw new Error(`Refusing symlink or non-directory updates dir: ${updatesDir}`);
	}
	if (platform !== "win32") {
		chmodSync(updatesDir, 0o700);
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
	const { pkgBuffer, expectedSha256, targetNextPath } = params;
	if (!isSafeAbsoluteBase(targetNextPath) || !targetNextPath.endsWith(`${sep}${NEXT_NSHPKG_FILENAME}`)) {
		throw new Error(`Unsafe target path for ${NEXT_NSHPKG_FILENAME}`);
	}
	if (pkgBuffer.byteLength <= 0 || pkgBuffer.byteLength > MAX_UI_BUNDLE_BYTES) {
		throw new Error(`UI .nshpkg size out of bounds: ${pkgBuffer.byteLength}`);
	}
	const actualSha256 = computeSha256Hex(pkgBuffer);
	if (!constantTimeHexEqual(actualSha256, expectedSha256)) {
		throw new Error("UI .nshpkg SHA-256 mismatch against signed manifest");
	}
	const resolvedTarget = resolve(targetNextPath);
	const updatesDir = dirname(resolvedTarget);
	assertSafeTargetDir(updatesDir, platform);
	if (existsSync(resolvedTarget) && !isRegularNonSymlinkFile(resolvedTarget)) {
		throw new Error(`Refusing symlink or non-regular target file: ${resolvedTarget}`);
	}

	const tmpPath = `${resolvedTarget}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
	let fd: number | null = null;
	try {
		fd = openSync(tmpPath, "wx", 0o600);
		writeFileSync(fd, pkgBuffer);
		fsyncSync(fd);
		closeSync(fd);
		fd = null;
		renameSync(tmpPath, resolvedTarget);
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
		if (existsSync(tmpPath)) {
			try {
				rmSync(tmpPath, { force: true });
			} catch {
				// Ignore temp cleanup error.
			}
		}
	}
}
