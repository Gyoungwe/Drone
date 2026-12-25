import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;
const realpathNative = realpathSync.native ?? realpathSync;
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

export function normalizePathKey(filePath: string): string {
	return CASE_INSENSITIVE_FS ? filePath.toLowerCase() : filePath;
}

/** Resolves a path identically to Pi's `read` tool (`normalizeUnicodeSpaces`, `stripAtPrefix`, `~`, `file://`). */
export function resolveReadCandidatePath(
	rawPath: string,
	cwd?: string,
): { readonly ok: true; readonly path: string } | { readonly ok: false } {
	const cleaned = rawPath.replaceAll(UNICODE_SPACES_RE, " ").trim().replace(/^@+/u, "").trim();
	if (!cleaned) return { ok: false };
	if (/^file:\/\//iu.test(cleaned)) {
		try {
			return { ok: true, path: resolve(fileURLToPath(cleaned)) };
		} catch {
			return { ok: false };
		}
	}
	const expanded =
		cleaned === "~"
			? homedir()
			: cleaned.startsWith("~/") || cleaned.startsWith("~\\")
				? resolve(homedir(), cleaned.slice(2))
				: cleaned;
	return { ok: true, path: cwd ? resolve(cwd, expanded) : resolve(expanded) };
}

/** Canonicalizes an existing or partially existing path using native realpath (resolving APFS/NTFS case). */
export function canonicalRealPath(filePath: string): string {
	const resolved = resolve(filePath);
	const missing: string[] = [];
	let cur = resolved;
	while (!existsSync(cur)) {
		const parent = dirname(cur);
		if (parent === cur) return normalizePathKey(resolved);
		missing.push(basename(cur));
		cur = parent;
	}
	try {
		const base = realpathNative(cur);
		return normalizePathKey(missing.length ? join(base, ...missing.reverse()) : base);
	} catch {
		return normalizePathKey(resolved);
	}
}

export function isPathUnderDir(candidateKey: string, dirKey: string): boolean {
	if (!candidateKey || !dirKey) return false;
	const rel = relative(dirKey, candidateKey);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function registerBlockedSkillPaths(
	skillName: string,
	filePath: string | undefined,
	baseDir: string | undefined,
	blockedPaths: Map<string, string>,
	blockedDirs: Map<string, string>,
): void {
	const addDir = (dir: string) => {
		const absDir = resolve(dir);
		if (dirname(absDir) === absDir) return;
		blockedDirs.set(normalizePathKey(absDir), skillName);
		blockedDirs.set(canonicalRealPath(absDir), skillName);
	};
	if (filePath) {
		const abs = resolve(filePath);
		blockedPaths.set(normalizePathKey(abs), skillName);
		blockedPaths.set(canonicalRealPath(abs), skillName);
		addDir(dirname(abs));
	}
	if (baseDir) addDir(baseDir);
}

export function matchBlockedSkillPath(
	resolvedPath: string,
	blockedPaths: ReadonlyMap<string, string>,
	blockedDirs?: ReadonlyMap<string, string>,
): string | undefined {
	const keys = [normalizePathKey(resolvedPath), canonicalRealPath(resolvedPath)];
	for (const key of keys) {
		const hit = blockedPaths.get(key);
		if (hit) return hit;
	}
	if (!blockedDirs?.size) return undefined;
	for (const [dirKey, skillName] of blockedDirs) {
		for (const key of keys) {
			if (isPathUnderDir(key, dirKey)) return skillName;
		}
	}
	return undefined;
}

export function checkBlockedSkillRead(
	rawPath: string | undefined,
	cwd: string | undefined,
	blockedPaths: ReadonlyMap<string, string>,
	blockedDirs?: ReadonlyMap<string, string>,
): { block: true; reason: string } | undefined {
	if (!rawPath) return undefined;
	const candidate = resolveReadCandidatePath(rawPath, cwd);
	if (!candidate.ok) {
		return { block: true, reason: `技能门控已拦截读取（${rawPath}）：非法路径或不可解析的 file:// URI。` };
	}
	const blocked = matchBlockedSkillPath(candidate.path, blockedPaths, blockedDirs);
	return blocked
		? {
				block: true,
				reason: `技能门控已拦截读取（${blocked}）：该技能已在当前会话中禁用，禁止按路径直接读入。`,
			}
		: undefined;
}
