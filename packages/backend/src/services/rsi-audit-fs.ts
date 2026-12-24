import * as fs from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const RSI_MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const READ_FLAGS = fs.constants.O_RDONLY | NOFOLLOW;

export function realpathNativeSafe(target: string): string | null {
	try {
		const fn = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;
		return fn(target);
	} catch {
		return null;
	}
}

export function lstatSafe(target: string): fs.Stats | null {
	try {
		return fs.lstatSync(target);
	} catch {
		return null;
	}
}

function lstatStrict(target: string): fs.Stats | null {
	try {
		return fs.lstatSync(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

function assertNotSymlink(target: string, expected?: "file" | "dir"): void {
	const st = lstatStrict(target);
	if (!st) return;
	if (st.isSymbolicLink()) throw new Error(`Refusing symlinked RSI path: ${target}`);
	if (expected === "dir" && !st.isDirectory()) throw new Error(`Expected directory: ${target}`);
	if (expected === "file" && !st.isFile()) throw new Error(`Expected regular file: ${target}`);
}

export function assertSafeRsiPath(targetPath: string, kind: "file" | "dir" = "file"): void {
	const resolved = resolve(targetPath);
	const root = parse(resolved).root;
	const startDir = kind === "dir" ? resolved : dirname(resolved);
	assertNotSymlink(startDir, "dir");
	for (let cur = dirname(startDir); cur !== root && dirname(cur) !== root; ) {
		assertNotSymlink(cur, "dir");
		const next = dirname(cur);
		if (next === cur) break;
		cur = next;
	}
	if (kind === "file") assertNotSymlink(resolved, "file");
}

export function assertContainedInRoot(rootDir: string, targetPath: string): void {
	const resolvedRoot = resolve(rootDir);
	const resolvedTarget = resolve(targetPath);
	const rel = relative(resolvedRoot, resolvedTarget);
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
		throw new Error(`Path escapes allowed root: ${targetPath}`);
	}
	const realRoot = realpathNativeSafe(resolvedRoot);
	if (!realRoot) return;
	let probe = resolvedTarget;
	while (!lstatStrict(probe)) {
		const next = dirname(probe);
		if (next === probe) return;
		probe = next;
	}
	const realProbe = realpathNativeSafe(probe);
	if (!realProbe) return;
	const realRel = relative(realRoot, realProbe);
	if (isAbsolute(realRel) || realRel === ".." || realRel.startsWith(`..${sep}`)) {
		throw new Error(`Resolved path escapes allowed root via symlink: ${targetPath}`);
	}
}

export function ensurePrivateDirTree(rootDir: string, targetDir: string): void {
	assertSafeRsiPath(rootDir, "dir");
	assertSafeRsiPath(targetDir, "dir");
	assertContainedInRoot(rootDir, targetDir);
	const resolvedRoot = resolve(rootDir);
	const resolvedTarget = resolve(targetDir);
	const rel = relative(resolvedRoot, resolvedTarget);
	let cur = resolvedRoot;
	const dirs = [cur];
	for (const seg of rel ? rel.split(sep).filter(Boolean) : []) {
		cur = join(cur, seg);
		dirs.push(cur);
	}
	for (const d of dirs) {
		assertSafeRsiPath(d, "dir");
		fs.mkdirSync(d, { recursive: true, mode: 0o700 });
		if (process.platform !== "win32") fs.chmodSync(d, 0o700);
		assertSafeRsiPath(d, "dir");
	}
	assertContainedInRoot(resolvedRoot, resolvedTarget);
}

export function isWithinRootNoSymlink(rootDir: string, targetPath: string): boolean {
	const resolvedRoot = resolve(rootDir);
	const resolvedTarget = resolve(targetPath);
	const rel = relative(resolvedRoot, resolvedTarget);
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
	const rootStat = lstatSafe(resolvedRoot);
	if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
	let cur = resolvedTarget;
	while (cur !== resolvedRoot) {
		const st = lstatSafe(cur);
		if (st?.isSymbolicLink()) return false;
		const next = dirname(cur);
		if (next === cur) return false;
		cur = next;
	}
	const realRoot = realpathNativeSafe(resolvedRoot);
	const realTarget = realpathNativeSafe(resolvedTarget);
	if (realRoot && realTarget) {
		const realRel = relative(realRoot, realTarget);
		if (isAbsolute(realRel) || realRel === ".." || realRel.startsWith(`..${sep}`)) return false;
	}
	return true;
}

export function readBoundedFile(
	filePath: string,
	budget: { remaining: number },
	rootDir?: string,
): string | null {
	if (rootDir && !isWithinRootNoSymlink(rootDir, filePath)) return null;
	const st = lstatSafe(filePath);
	if (
		!st ||
		st.isSymbolicLink() ||
		!st.isFile() ||
		st.size <= 0 ||
		st.size > RSI_MAX_SINGLE_FILE_BYTES ||
		st.size > budget.remaining
	) {
		return null;
	}
	let fd: number;
	try {
		fd = fs.openSync(filePath, READ_FLAGS);
	} catch {
		return null;
	}
	try {
		if (!NOFOLLOW && rootDir && !isWithinRootNoSymlink(rootDir, filePath)) return null;
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.size > RSI_MAX_SINGLE_FILE_BYTES || fst.size > budget.remaining) return null;
		const buf = Buffer.allocUnsafe(fst.size);
		let offset = 0;
		while (offset < fst.size) {
			const n = fs.readSync(fd, buf, offset, fst.size - offset, null);
			if (n <= 0) break;
			offset += n;
		}
		budget.remaining = Math.max(0, budget.remaining - offset);
		return buf.subarray(0, offset).toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}

export function listRecentFiles(
	dir: string,
	ext: string,
	cutoffMs: number,
	recursive: boolean,
	rootDir?: string,
): { path: string; mtimeMs: number }[] {
	if (rootDir && !isWithinRootNoSymlink(rootDir, dir)) return [];
	const st = lstatSafe(dir);
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
	const out: { path: string; mtimeMs: number }[] = [];
	const walk = (cur: string, depth: number) => {
		if (depth > 4) return;
		for (const name of fs.readdirSync(cur)) {
			const full = join(cur, name);
			const fst = lstatSafe(full);
			if (!fst || fst.isSymbolicLink()) continue;
			if (fst.isDirectory() && recursive) walk(full, depth + 1);
			else if (fst.isFile() && name.endsWith(ext) && fst.mtimeMs >= cutoffMs) {
				out.push({ path: full, mtimeMs: fst.mtimeMs });
			}
		}
	};
	walk(dir, 0);
	return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}
