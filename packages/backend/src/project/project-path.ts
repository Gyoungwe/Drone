import { existsSync, realpathSync } from "node:fs";
import { realpath as fsRealpathNative } from "node:fs/promises";
import { dirname, join, posix as posixPath, win32 as win32Path } from "node:path";
import { pathFoldsCase } from "@gyoungwe/drone-contracts/permissions";
import { canonical, canonicalAsync, DEFAULT_CANONICAL_TIMEOUT_MS } from "./project-roster";

export interface ProjectPathCompareOptions {
	readonly platform?: NodeJS.Platform;
	readonly foldsCase?: (path: string) => boolean;
	readonly timeoutMs?: number;
}

const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:\\$/;
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:\\/;
const WIN_DRIVE_ONLY_RE = /^[A-Za-z]:$/;
const WIN_UNC_PREFIX_RE = /^\\\\[^\\]+\\[^\\]+/;

export function isAbsoluteProjectPath(raw: string, platform: NodeJS.Platform = process.platform): boolean {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) return false;
	if (platform === "win32") {
		const slashed = trimmed.replaceAll("/", "\\");
		return WIN_DRIVE_PREFIX_RE.test(slashed) || WIN_UNC_PREFIX_RE.test(slashed);
	}
	return trimmed.startsWith("/");
}

function resolveCompareOptions(options?: NodeJS.Platform | ProjectPathCompareOptions): Required<
	Pick<ProjectPathCompareOptions, "platform" | "timeoutMs">
> & {
	readonly foldsCase?: (path: string) => boolean;
} {
	if (typeof options === "string") {
		return { platform: options, timeoutMs: DEFAULT_CANONICAL_TIMEOUT_MS };
	}
	return {
		platform: options?.platform ?? process.platform,
		timeoutMs: options?.timeoutMs ?? DEFAULT_CANONICAL_TIMEOUT_MS,
		foldsCase: options?.foldsCase,
	};
}

function shouldFoldCase(
	normalized: string,
	platform: NodeJS.Platform,
	foldsCase?: (path: string) => boolean,
): boolean {
	if (foldsCase) return foldsCase(normalized);
	if (platform === "darwin" || platform === "win32") return true;
	// On Linux, probe the actual filesystem (handles mounted APFS/NTFS/ext4-casefold)
	// only when the path exists; missing paths stay case-sensitive.
	return existsSync(normalized) ? pathFoldsCase(normalized) : false;
}

function normalizeSeparatorsAndTrailing(raw: string, platform: NodeJS.Platform): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) return "";
	if (platform === "win32") {
		const slashed = trimmed.replaceAll("/", "\\");
		if (!isAbsoluteProjectPath(slashed, "win32")) return "";
		let win = win32Path.normalize(slashed);
		if (WIN_DRIVE_ROOT_RE.test(win)) return win;
		win = win.replace(/\\+$/, "");
		if (WIN_DRIVE_ONLY_RE.test(win)) win = `${win}\\`;
		return isAbsoluteProjectPath(win, "win32") ? win : "";
	}
	if (!trimmed.startsWith("/")) return "";
	const posix = posixPath.normalize(trimmed);
	return posix.length > 1 ? posix.replace(/\/+$/, "") : posix;
}

/**
 * Normalizes a project path into a deterministic comparison key across macOS, Windows, and Linux:
 * rejects relative/NUL inputs, unifies separators, collapses `.`/`..`, trims trailing slashes
 * (preserving `/` and `C:\`), normalizes Unicode NFC, and folds case on case-insensitive platforms
 * or filesystems (`pathFoldsCase`).
 */
export function foldProjectPath(raw: string, options?: NodeJS.Platform | ProjectPathCompareOptions): string {
	const { platform, foldsCase } = resolveCompareOptions(options);
	const sepNormalized = normalizeSeparatorsAndTrailing(raw, platform);
	if (!sepNormalized) return "";
	const nfc = sepNormalized.normalize("NFC");
	return shouldFoldCase(nfc, platform, foldsCase) ? nfc.toLowerCase() : nfc;
}

const hasDotDotSegment = (raw: string): boolean => raw.split(/[\\/]/).includes("..");

function splitTrailingSegment(raw: string): { readonly parent: string; readonly seg: string } | null {
	const cleaned = raw.replace(/[\\/]+$/, "");
	if (!cleaned) return null;
	const parent = dirname(cleaned);
	if (parent === cleaned) return null;
	const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
	const seg = idx >= 0 ? cleaned.slice(idx + 1) : "";
	if (!seg || seg === "." || seg === "..") return null;
	return { parent, seg };
}

function canonicalPreservingDotDotSync(raw: string): string {
	if (process.platform === "win32" || !hasDotDotSegment(raw)) return canonical(raw);
	try {
		return realpathSync.native(raw);
	} catch {
		const tail: string[] = [];
		let cursor = raw;
		for (;;) {
			const split = splitTrailingSegment(cursor);
			if (!split) return canonical(raw);
			tail.unshift(split.seg);
			cursor = split.parent;
			try {
				return join(realpathSync.native(cursor), ...tail);
			} catch {
				// walk up to nearest existing symlink-resolved ancestor
			}
		}
	}
}

async function canonicalPreservingDotDotAsync(raw: string, timeoutMs: number): Promise<string> {
	if (process.platform === "win32" || !hasDotDotSegment(raw)) return canonicalAsync(raw, timeoutMs);
	try {
		return await fsRealpathNative(raw);
	} catch {
		const tail: string[] = [];
		let cursor = raw;
		for (;;) {
			const split = splitTrailingSegment(cursor);
			if (!split) return canonicalAsync(raw, timeoutMs);
			tail.unshift(split.seg);
			cursor = split.parent;
			try {
				return join(await fsRealpathNative(cursor), ...tail);
			} catch {
				// walk up to nearest existing symlink-resolved ancestor
			}
		}
	}
}

/**
 * Returns a canonical absolute local project directory suitable for storage/display
 * (preserves original casing, resolves symlinks via `canonical`), or `undefined` if invalid.
 */
export function normalizeLocalProjectDir(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!isAbsoluteProjectPath(trimmed, process.platform)) return undefined;
	const resolved = canonicalPreservingDotDotSync(trimmed);
	return resolved || undefined;
}

/** Synchronous canonical + folded comparison key for project isolation checks. */
export function normalizeProjectPathSync(
	raw: string,
	options?: NodeJS.Platform | ProjectPathCompareOptions,
): string {
	const trimmed = raw.trim();
	const { platform, foldsCase } = resolveCompareOptions(options);
	if (!isAbsoluteProjectPath(trimmed, platform)) return "";
	const isForeignPlatform = (platform === "win32") !== (process.platform === "win32");
	const base = isForeignPlatform ? trimmed : canonicalPreservingDotDotSync(trimmed);
	return foldProjectPath(base, { platform, foldsCase });
}

/**
 * Async canonical + folded comparison key: uses `canonicalAsync` (libuv pool, in-flight dedup,
 * and soft timeout to avoid hanging on macOS TCC-protected folders).
 */
export async function normalizeProjectPathAsync(
	raw: string,
	options?: NodeJS.Platform | ProjectPathCompareOptions,
): Promise<string> {
	const trimmed = raw.trim();
	const { platform, foldsCase, timeoutMs } = resolveCompareOptions(options);
	if (!isAbsoluteProjectPath(trimmed, platform)) return "";
	const isForeignPlatform = (platform === "win32") !== (process.platform === "win32");
	const resolved = isForeignPlatform ? trimmed : await canonicalPreservingDotDotAsync(trimmed, timeoutMs);
	return foldProjectPath(resolved, { platform, foldsCase });
}

async function boundedNativeRealpath(raw: string, timeoutMs: number): Promise<string> {
	const work = fsRealpathNative(raw).catch(() => raw);
	if (timeoutMs <= 0) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<string>((done) => {
				timer = setTimeout(() => done(raw), timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** Synchronous cross-platform project path equality (fail-closed on empty/relative/NUL inputs). */
export function areSameProjectPathsSync(
	a: string,
	b: string,
	options?: NodeJS.Platform | ProjectPathCompareOptions,
): boolean {
	const opts = resolveCompareOptions(options);
	const keyA = foldProjectPath(a, opts);
	const keyB = foldProjectPath(b, opts);
	if (!keyA || !keyB) return false;
	if (!hasDotDotSegment(a) && !hasDotDotSegment(b) && keyA === keyB) return true;
	const canonA = normalizeProjectPathSync(a, opts);
	const canonB = normalizeProjectPathSync(b, opts);
	if (canonA && canonB && canonA === canonB) return true;
	if (process.platform !== "win32" || opts.platform !== "win32") return false;
	const nativePath = (raw: string) => {
		try {
			return realpathSync.native(raw);
		} catch {
			return raw;
		}
	};
	const foldNativeA = foldProjectPath(nativePath(a), opts);
	const foldNativeB = foldProjectPath(nativePath(b), opts);
	return Boolean(foldNativeA && foldNativeB && foldNativeA === foldNativeB);
}

/**
 * Cross-platform project path equality (fail-closed on empty/relative/NUL inputs):
 * normalizes trailing slashes, separators, Unicode NFC, macOS/Windows/casefold casing,
 * symlinks via `canonicalAsync` (`util.promisify(fs.realpath)`), and Windows 8.3 short paths
 * via bounded native realpath fallback on Windows only.
 */
export async function areSameProjectPaths(
	a: string,
	b: string,
	options?: NodeJS.Platform | ProjectPathCompareOptions,
): Promise<boolean> {
	const opts = resolveCompareOptions(options);
	const lexA = foldProjectPath(a, opts);
	const lexB = foldProjectPath(b, opts);
	if (!lexA || !lexB) return false;
	if (!hasDotDotSegment(a) && !hasDotDotSegment(b) && lexA === lexB) return true;
	const [realA, realB] = await Promise.all([
		normalizeProjectPathAsync(a, opts),
		normalizeProjectPathAsync(b, opts),
	]);
	if (realA && realB && realA === realB) return true;
	if (process.platform !== "win32" || opts.platform !== "win32") return false;
	const [nativeA, nativeB] = await Promise.all([
		boundedNativeRealpath(a, opts.timeoutMs),
		boundedNativeRealpath(b, opts.timeoutMs),
	]);
	const foldNativeA = foldProjectPath(nativeA, opts);
	const foldNativeB = foldProjectPath(nativeB, opts);
	return Boolean(foldNativeA && foldNativeB && foldNativeA === foldNativeB);
}

/** Filters items strictly belonging to `targetProjectDir` (fail-closed on missing/relative/invalid paths). */
export async function filterByProjectDir<T>(
	items: readonly T[],
	targetProjectDir: string,
	getProjectDir: (item: T) => string | undefined | null,
	options?: ProjectPathCompareOptions,
): Promise<T[]> {
	const opts = resolveCompareOptions(options);
	const target = targetProjectDir.trim();
	if (!isAbsoluteProjectPath(target, opts.platform)) return [];
	const results = await Promise.all(
		items.map(async (item) => {
			const candidate = getProjectDir(item);
			if (typeof candidate !== "string" || !candidate.trim()) return false;
			return areSameProjectPaths(candidate, target, opts);
		}),
	);
	return items.filter((_, idx) => results[idx]);
}
