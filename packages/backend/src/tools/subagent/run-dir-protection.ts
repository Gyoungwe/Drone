import { chmodSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export {
	buildComputeOperationId,
	type CaptureDirManifestOptions,
	type ComputeIdempotencyRecord,
	type ComputeIdempotencyStore,
	captureDirManifest,
	createComputeIdempotencyStore,
	type DirManifest,
	type DirManifestDiff,
	type DirManifestEntry,
	verifyDirManifest,
} from "./run-dir-manifest";

export interface ProtectReadOnlyOptions {
	readonly projectRoot: string;
	readonly platform?: NodeJS.Platform;
	readonly chmodSyncImpl?: (path: string, mode: number) => void;
}
export interface RestoreReadOnlyResult {
	readonly restored: number;
	readonly errors: readonly string[];
}
export interface ReadOnlyProtectionHandle {
	readonly protected: boolean;
	readonly protectedDirs: readonly string[];
	readonly degradedReason?: string;
	restore(): RestoreReadOnlyResult;
}
interface SavedModeEntry {
	readonly path: string;
	readonly mode: number;
	readonly isDir: boolean;
	readonly depth: number;
}

export const realpathNative = (targetPath: string): string =>
	typeof realpathSync.native === "function" ? realpathSync.native(targetPath) : realpathSync(targetPath);

function foldPath(targetPath: string): string {
	return process.platform === "win32" || process.platform === "darwin"
		? targetPath.normalize("NFC").toLowerCase()
		: targetPath;
}

function isInsideRoot(root: string, target: string): boolean {
	const rel = relative(foldPath(root), foldPath(target));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function hasSymlinkSegmentBelow(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return false;
	let cursor = root;
	for (const part of rel.split(sep).filter(Boolean)) {
		cursor = join(cursor, part);
		const st = lstatSync(cursor, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink()) return true;
	}
	return false;
}

export function resolveValidatedDir(
	rawDir: string,
	canonicalProjectRoot: string,
	rawProjectRoot: string,
): { ok: true; dir: string } | { ok: false; reason: string } {
	const trimmed = rawDir.trim();
	if (!trimmed || trimmed.includes("\0")) return { ok: false, reason: "empty_or_invalid_dir" };
	let resolved = isAbsolute(trimmed) ? resolve(trimmed) : resolve(canonicalProjectRoot, trimmed);
	if (isAbsolute(trimmed) && isInsideRoot(rawProjectRoot, resolved)) {
		const relFromRaw = relative(rawProjectRoot, resolved);
		resolved = relFromRaw ? resolve(canonicalProjectRoot, relFromRaw) : canonicalProjectRoot;
	}
	if (
		isInsideRoot(canonicalProjectRoot, resolved) &&
		hasSymlinkSegmentBelow(canonicalProjectRoot, resolved)
	) {
		return { ok: false, reason: `symlink_dir_rejected:${trimmed}` };
	}
	const st = lstatSync(resolved, { throwIfNoEntry: false });
	if (!st) return { ok: false, reason: `missing_dir:${trimmed}` };
	if (st.isSymbolicLink()) return { ok: false, reason: `symlink_dir_rejected:${trimmed}` };
	if (!st.isDirectory()) return { ok: false, reason: `not_a_directory:${trimmed}` };
	const canonical = realpathNative(resolved);
	return isInsideRoot(canonicalProjectRoot, canonical)
		? { ok: true, dir: canonical }
		: { ok: false, reason: `dir_outside_project:${trimmed}` };
}

function walkTreeNoSymlinks(rootDir: string, seen: Map<string, SavedModeEntry>): void {
	const st = lstatSync(rootDir);
	if (st.isSymbolicLink()) throw new Error(`symlink_entry_rejected:${rootDir}`);
	if (!st.isDirectory()) return;
	for (const name of readdirSync(rootDir).sort()) {
		const child = join(rootDir, name);
		const childStat = lstatSync(child);
		if (childStat.isSymbolicLink()) throw new Error(`symlink_entry_rejected:${child}`);
		if (childStat.isDirectory()) walkTreeNoSymlinks(child, seen);
		else if (childStat.isFile() && !seen.has(child)) {
			seen.set(child, {
				path: child,
				mode: childStat.mode & 0o7777,
				isDir: false,
				depth: child.split(sep).length,
			});
		}
	}
	if (!seen.has(rootDir)) {
		seen.set(rootDir, {
			path: rootDir,
			mode: st.mode & 0o7777,
			isDir: true,
			depth: rootDir.split(sep).length,
		});
	}
}

function restoreEntries(
	entries: readonly SavedModeEntry[],
	chmodFn: (path: string, mode: number) => void,
): RestoreReadOnlyResult {
	const ordered = [...entries].sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.depth - b.depth));
	let restored = 0;
	const errors: string[] = [];
	for (const entry of ordered) {
		try {
			chmodFn(entry.path, entry.mode);
			restored += 1;
		} catch (error) {
			errors.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { restored, errors };
}

const degradedHandle = (degradedReason: string): ReadOnlyProtectionHandle => ({
	protected: false,
	protectedDirs: [],
	degradedReason,
	restore: () => ({ restored: 0, errors: [] }),
});

/** L2: Apply POSIX read-only protection on explicit project data directories and record original modes for exact restore. */
export function protectReadOnlyDirs(
	dirs: readonly string[],
	options: ProtectReadOnlyOptions,
): ReadOnlyProtectionHandle {
	if ((options.platform ?? process.platform) === "win32")
		return degradedHandle("windows_posix_chmod_unavailable");
	if (!dirs.length) return degradedHandle("no_protected_dirs");
	const rawProjectRoot = resolve(options.projectRoot);
	let canonicalProjectRoot: string;
	try {
		canonicalProjectRoot = realpathNative(rawProjectRoot);
	} catch {
		return degradedHandle("invalid_project_root");
	}
	const validatedDirs: string[] = [];
	for (const rawDir of dirs) {
		const check = resolveValidatedDir(rawDir, canonicalProjectRoot, rawProjectRoot);
		if (!check.ok) return degradedHandle(check.reason);
		if (!validatedDirs.includes(check.dir)) validatedDirs.push(check.dir);
	}
	const chmodFn = options.chmodSyncImpl ?? chmodSync;
	const seen = new Map<string, SavedModeEntry>();
	try {
		for (const dir of validatedDirs) walkTreeNoSymlinks(dir, seen);
	} catch (error) {
		return degradedHandle(error instanceof Error ? error.message : String(error));
	}
	const entries = [...seen.values()].sort((a, b) =>
		a.isDir !== b.isDir ? (a.isDir ? 1 : -1) : b.depth - a.depth,
	);
	const applied: SavedModeEntry[] = [];
	try {
		for (const entry of entries) {
			chmodFn(entry.path, entry.mode & ~0o222);
			applied.push(entry);
		}
	} catch (error) {
		restoreEntries(applied, chmodFn);
		return degradedHandle(`chmod_failed:${error instanceof Error ? error.message : String(error)}`);
	}
	let restored = false;
	return {
		protected: true,
		protectedDirs: validatedDirs,
		restore() {
			if (restored) return { restored: 0, errors: [] };
			restored = true;
			return restoreEntries(applied, chmodFn);
		},
	};
}
