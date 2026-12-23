import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { NshHostError } from "../types";

const ENCODED_SLASH_RE = /%2f|%5c|%00/i;
const WIN_DRIVE_PATH_RE = /^\/[A-Za-z]:\//;

export function hasUnsafeControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

/**
 * Unwraps a local `file:///` or `file://localhost/` URI into a filesystem path.
 * Non-`file:` strings are returned unchanged. Rejects remote hosts, credentials,
 * ports, queries, fragments, encoded slashes/NULs, and control characters.
 */
export function unwrapLocalFileUri(raw: string, platform: NodeJS.Platform = process.platform): string {
	if (!/^file:/i.test(raw)) return raw;
	if (hasUnsafeControlChars(raw) || ENCODED_SLASH_RE.test(raw)) {
		throw new NshHostError("INVALID_PATH", "Invalid file URI path");
	}
	if (!/^file:\/\/(?:localhost)?\//i.test(raw)) {
		throw new NshHostError("INVALID_PATH", "Only local file:/// or file://localhost/ URIs are allowed");
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new NshHostError("INVALID_PATH", "Malformed file URI");
	}
	if (
		url.protocol !== "file:" ||
		(url.hostname !== "" && url.hostname.toLowerCase() !== "localhost") ||
		url.username !== "" ||
		url.password !== "" ||
		url.port !== "" ||
		url.search !== "" ||
		url.hash !== ""
	) {
		throw new NshHostError("INVALID_PATH", "Unsupported file URI authority or query");
	}
	let decoded: string;
	try {
		decoded = decodeURIComponent(url.pathname);
	} catch {
		throw new NshHostError("INVALID_PATH", "Invalid UTF-8 percent-encoding in file URI");
	}
	if (!decoded || hasUnsafeControlChars(decoded)) {
		throw new NshHostError("INVALID_PATH", "Invalid decoded file URI path");
	}
	if (platform === "win32") {
		if (WIN_DRIVE_PATH_RE.test(decoded)) return decoded.slice(1).replaceAll("/", "\\");
		throw new NshHostError("INVALID_PATH", "Invalid Windows file URI path");
	}
	if (decoded.includes("\\")) {
		throw new NshHostError("INVALID_PATH", "Backslashes are not allowed in POSIX file URI");
	}
	return decoded;
}

/**
 * Expands leading `~` or `~/` (and `~\` on Windows) to the current user's home directory.
 * Does not expand `~user/...`. Callers must still enforce workspace boundary checks.
 */
export function expandHomeTilde(raw: string, home: string = homedir()): string {
	if (raw === "~") return home;
	if (raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))) {
		return join(home, raw.slice(2));
	}
	return raw;
}

/** Normalizes `file://` URI and `~/` prefix for a single workspace path input. */
export function normalizeWorkspacePathInput(raw: string): string {
	if (typeof raw !== "string" || !raw.trim() || hasUnsafeControlChars(raw)) {
		throw new NshHostError("INVALID_PATH", "Invalid workspace path");
	}
	const trimmed = raw.trim();
	const unwrapped = unwrapLocalFileUri(trimmed);
	const expanded = expandHomeTilde(unwrapped);
	if (!expanded.trim() || hasUnsafeControlChars(expanded)) {
		throw new NshHostError("INVALID_PATH", "Invalid workspace path");
	}
	return expanded;
}

/**
 * Parses arguments for `workspace.readFile`: accepts positional `(path, cwd?)`
 * or an options object `{ path, cwd? }`.
 */
export function parseWorkspaceReadArgs(rawPath: unknown, rawCwd?: unknown): { path: string; cwd?: string } {
	const fallbackCwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : undefined;
	if (rawPath && typeof rawPath === "object" && !Array.isArray(rawPath)) {
		const rec = rawPath as { path?: unknown; cwd?: unknown };
		if (typeof rec.path !== "string") {
			throw new NshHostError("INVALID_PATH", "workspace.readFile requires a string path");
		}
		const objCwd = typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : undefined;
		return { path: rec.path, cwd: objCwd ?? fallbackCwd };
	}
	if (typeof rawPath !== "string") {
		throw new NshHostError("INVALID_PATH", "workspace.readFile requires a string path");
	}
	return { path: rawPath, cwd: fallbackCwd };
}

/**
 * Matches a normalized absolute path against its `realpathSync` result while allowing
 * macOS standard system root aliases (`/var`, `/tmp`, `/etc` -> `/private/*`).
 */
export function matchesCanonicalOrDarwinAlias(
	normalized: string,
	real: string,
	fold: (value: string) => string,
): boolean {
	if (fold(normalized) === fold(real)) return true;
	if (process.platform === "darwin") {
		for (const alias of ["/var", "/tmp", "/etc"]) {
			if (normalized === alias || normalized.startsWith(`${alias}/`)) {
				if (fold(`/private${normalized}`) === fold(real)) return true;
			}
		}
	}
	return false;
}

export function pickUniqueActiveWorkspaceRoot(workspaceRoots: Iterable<string>): string | undefined {
	const unique = new Set<string>();
	for (const root of workspaceRoots) {
		if (!root || !existsSync(root)) continue;
		try {
			unique.add(realpathSync(root));
		} catch {
			// Skip inaccessible roots
		}
	}
	if (unique.size === 1) return [...unique][0];
	return undefined;
}

export function resolveCandidateWithBase(candidate: string, baseDir: string): string {
	return isAbsolute(candidate) ? candidate : resolve(baseDir, candidate);
}
