import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	realpathSync,
	type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const DRONE_APP_ID = "ai.drone.desktop";
export const UPDATES_SUBDIR = "updates";
export const NEXT_NSHPKG_FILENAME = "next.nshpkg";
export const OPEN_READ_NOFOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const APP_BUNDLE_CONTENTS_RE = /\.app[\\/]contents(?:[\\/]|$)/i;
const DARWIN_OS_ROOT_LINKS = new Map([
	["/var", "/private/var"],
	["/tmp", "/private/tmp"],
	["/etc", "/private/etc"],
]);

export interface StagedFileIdentity {
	readonly dev: number;
	readonly ino: number;
}

function hasAsciiControl(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function splitPathSegments(value: string, platform: NodeJS.Platform): string[] {
	return platform === "win32" ? value.split(/[\\/]+/) : value.split("/");
}

export function isSafeAbsoluteBase(
	raw: string | undefined,
	platform: NodeJS.Platform = process.platform,
): raw is string {
	if (typeof raw !== "string") return false;
	if (!raw || raw.trim() !== raw || hasAsciiControl(raw)) return false;
	if (raw.startsWith("\\\\") || raw.startsWith("//")) return false;
	if (splitPathSegments(raw, platform).some((seg) => seg === "..")) return false;
	if (platform === "win32") return WINDOWS_DRIVE_RE.test(raw) || isAbsolute(raw);
	return raw.startsWith("/") && !WINDOWS_DRIVE_RE.test(raw);
}

export function lstatOrNull(targetPath: string): Stats | null {
	try {
		return lstatSync(targetPath);
	} catch (error) {
		if ((error as { code?: unknown })?.code === "ENOENT") return null;
		throw error;
	}
}

export function isRegularNonSymlink(targetPath: string, kind: "file" | "dir"): boolean {
	try {
		const st = lstatSync(targetPath);
		return !st.isSymbolicLink() && (kind === "file" ? st.isFile() : st.isDirectory());
	} catch {
		return false;
	}
}

export function sameFileIdentity(a: StagedFileIdentity, b: StagedFileIdentity): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

export function closeQuietly(fd: number | null): void {
	if (fd === null) return;
	try {
		closeSync(fd);
	} catch {
		// Ignore close failure during cleanup.
	}
}

function isAllowedDarwinOsLink(current: string, platform: NodeJS.Platform): boolean {
	if (platform !== "darwin") return false;
	const expectedTarget = DARWIN_OS_ROOT_LINKS.get(current);
	if (!expectedTarget) return false;
	try {
		return realpathSync(current) === expectedTarget;
	} catch {
		return false;
	}
}

/**
 * Walks every existing path component from filesystem root down to `absPath`, rejecting
 * any symlink (except exact macOS OS root links `/var`, `/tmp`, `/etc`). Returns the
 * nearest existing ancestor path and trailing non-existent segments.
 */
export function inspectExistingPathChain(
	absPath: string,
	platform: NodeJS.Platform,
): { readonly nearestExisting: string; readonly missingSegments: readonly string[] } {
	const resolved = resolve(absPath);
	const { root } = parse(resolved);
	const rest = splitPathSegments(resolved.slice(root.length), platform).filter(Boolean);
	let current = root;
	for (let i = 0; i < rest.length; i += 1) {
		const next = join(current, rest[i] ?? "");
		const st = lstatOrNull(next);
		if (!st) return { nearestExisting: current, missingSegments: rest.slice(i) };
		if (st.isSymbolicLink()) {
			if (!isAllowedDarwinOsLink(next, platform)) {
				throw new Error(`Refusing symlink in path chain: ${next}`);
			}
			current = next;
			continue;
		}
		if (i < rest.length - 1 && !st.isDirectory()) {
			throw new Error(`Refusing non-directory ancestor in path chain: ${next}`);
		}
		current = next;
	}
	return { nearestExisting: current, missingSegments: [] };
}

function resolveForbiddenUiRealPath(
	forbiddenUiDir: string | undefined,
	platform: NodeJS.Platform,
): string | null {
	if (forbiddenUiDir === undefined) return null;
	if (!isSafeAbsoluteBase(forbiddenUiDir, platform)) {
		throw new Error(`Invalid forbidden DRONE_NSH_UI_DIR: ${forbiddenUiDir}`);
	}
	const resolved = resolve(forbiddenUiDir);
	inspectExistingPathChain(resolved, platform);
	return realpathSync(resolved);
}

function assertNotInsideAppOrUiDir(realUpdatesDir: string, realForbiddenUi: string | null): void {
	if (APP_BUNDLE_CONTENTS_RE.test(realUpdatesDir)) {
		throw new Error(`Refusing .nshpkg write inside app bundle: ${realUpdatesDir}`);
	}
	if (!realForbiddenUi) return;
	if (realUpdatesDir === realForbiddenUi || realUpdatesDir.startsWith(`${realForbiddenUi}${sep}`)) {
		throw new Error(`Refusing .nshpkg write inside DRONE_NSH_UI_DIR: ${realUpdatesDir}`);
	}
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

/**
 * Validates ancestor symlinks and forbidden `.app/Contents` / `DRONE_NSH_UI_DIR` ranges
 * strictly before any `mkdirSync` or `chmodSync`, then ensures `updatesDir` (`0700`).
 */
export function assertSafeTargetDirChain(
	updatesDir: string,
	platform: NodeJS.Platform,
	baseDir?: string,
	forbiddenUiDir?: string,
): string {
	const realForbiddenUi = resolveForbiddenUiRealPath(forbiddenUiDir, platform);
	if (baseDir !== undefined) {
		if (!isSafeAbsoluteBase(baseDir, platform)) {
			throw new Error(`Unsafe base directory for ${NEXT_NSHPKG_FILENAME}`);
		}
		const resolvedBase = resolve(baseDir);
		const rel = relative(resolvedBase, updatesDir);
		if (!rel || isAbsolute(rel) || rel.startsWith("..") || rel.split(sep).includes("..")) {
			throw new Error(`Target updates directory escapes baseDir: ${updatesDir}`);
		}
		inspectExistingPathChain(resolvedBase, platform);
	}
	const chain = inspectExistingPathChain(updatesDir, platform);
	const predictedRealUpdatesDir = join(realpathSync(chain.nearestExisting), ...chain.missingSegments);
	assertNotInsideAppOrUiDir(predictedRealUpdatesDir, realForbiddenUi);
	assertNotInsideAppOrUiDir(updatesDir, realForbiddenUi);

	if (baseDir !== undefined) {
		const resolvedBase = resolve(baseDir);
		ensureDirOrCreate(resolvedBase, 0o700, true);
		let current = resolvedBase;
		for (const seg of relative(resolvedBase, updatesDir).split(sep)) {
			current = join(current, seg);
			ensureDirOrCreate(current, current === updatesDir ? 0o700 : 0o755);
		}
	} else {
		const appDir = dirname(updatesDir);
		ensureDirOrCreate(dirname(appDir), 0o755, true);
		ensureDirOrCreate(appDir, 0o700);
		ensureDirOrCreate(updatesDir, 0o700);
	}
	if (platform !== "win32") chmodSync(updatesDir, 0o700);
	const realUpdatesDir = realpathSync(updatesDir);
	assertNotInsideAppOrUiDir(realUpdatesDir, realForbiddenUi);
	return realUpdatesDir;
}

export function assertTargetFileNotSymlink(targetPath: string): void {
	const existing = lstatOrNull(targetPath);
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw new Error(`Refusing symlink or non-regular target file: ${targetPath}`);
	}
}
