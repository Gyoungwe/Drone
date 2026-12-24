import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { redactRecall, scrubSecrets } from "@gyoungwe/drone-contracts";
import type { RsiAuditBundle } from "./rsi-audit-scan";

export const RSI_MAX_SCANNED_SESSIONS = 50;
export const RSI_MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
export const RSI_MAX_TOTAL_READ_BYTES = 20 * 1024 * 1024;
export const RSI_MAX_BUNDLE_BYTES = 32 * 1024;
export const RSI_MAX_ERROR_CHARS = 300;
export const RSI_MAX_USER_SAMPLE_CHARS = 240;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const READ_FLAGS = fs.constants.O_RDONLY | NOFOLLOW;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_KEY_RE =
	/(?:^|[_-])(?:api[_-]?key|apikey|access[_-]?key|secret|secret[_-]?key|private[_-]?key|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|pass|credential|credentials|cookie|authorization|auth)$/i;
const EXTRA_PRIVATE_KEY_RE =
	/-----BEGIN\s+[A-Z0-9 \t\r\n]{0,40}PRIVATE KEY BLOCK-----[\s\S]*?(?:-----END\s+[A-Z0-9 \t\r\n]{0,40}PRIVATE KEY BLOCK-----|$)/gi;
const MULTILINE_AUTH_RE = /\b((?:bearer|basic)[ \t]*[\r\n]+[ \t]*)[^\s,;"']+/gi;
const EXTRA_VENDOR_TOKEN_RE =
	/(?<![A-Za-z0-9])(?:hf_[A-Za-z0-9]{16,}|xapp-[A-Za-z0-9-]{8,}|pypi-[A-Za-z0-9_-]{16,}|(?:rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g;
const WS_URL_RE = /\bwss?:\/\/[^\s<>()"'`]+/giu;

const escapeRe = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function realpathNativeSafe(target: string): string | null {
	try {
		const fn = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;
		return fn(target);
	} catch {
		return null;
	}
}

function pathVariants(rawPath: string): string[] {
	const out = new Set<string>();
	const add = (p: string | null) => {
		if (!p) return;
		out.add(p);
		const fwd = p.replaceAll("\\", "/");
		if (fwd !== p) out.add(fwd);
	};
	const resolved = resolve(rawPath);
	add(resolved);
	add(realpathNativeSafe(resolved));
	return [...out].sort((a, b) => b.length - a.length);
}

function stripWsUrls(text: string): string {
	return text.replaceAll(WS_URL_RE, (raw) => {
		try {
			const parsed = new URL(raw);
			if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) return raw;
			parsed.username = "";
			parsed.password = "";
			parsed.search = "";
			parsed.hash = "";
			return parsed.toString();
		} catch {
			return "[redacted URL]";
		}
	});
}

function redactPathsAndSecrets(raw: string, projectRoots: readonly string[]): string {
	const pre = stripWsUrls(raw)
		.replaceAll(EXTRA_PRIVATE_KEY_RE, "[REDACTED]")
		.replaceAll(MULTILINE_AUTH_RE, "$1[REDACTED]")
		.replaceAll(EXTRA_VENDOR_TOKEN_RE, "[REDACTED]");
	let text = scrubSecrets(redactRecall(pre));
	projectRoots.forEach((root, idx) => {
		if (!root) return;
		for (const variant of pathVariants(root)) {
			text = text.replaceAll(new RegExp(escapeRe(variant), "gi"), `<PROJECT_${idx + 1}>`);
		}
	});
	const homes = new Set(
		[homedir(), process.env.HOME, process.env.USERPROFILE].filter((v): v is string => Boolean(v)),
	);
	for (const h of homes) {
		for (const variant of pathVariants(h)) {
			text = text.replaceAll(new RegExp(escapeRe(variant), "gi"), "<HOME>");
		}
	}
	text = text
		.replaceAll(/[A-Za-z]:\\Users\\[^\\\s"'`<>|]+/gi, "<HOME>")
		.replaceAll(/\/(?:Users|home)\/[^/\s"'`<>|]+/g, "<HOME>");
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control chars
	return text.replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ");
}

export function scrubRsiText(raw: string, limit: number, projectRoots: readonly string[] = []): string {
	const text = redactPathsAndSecrets(raw, projectRoots).replaceAll(/\s+/g, " ").trim();
	return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
}

export function scrubRsiMarkdown(raw: string, limit: number, projectRoots: readonly string[] = []): string {
	const text = redactPathsAndSecrets(raw, projectRoots).replaceAll(/\r\n?/g, "\n").trim();
	return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
}

export function scrubRsiValue(
	val: unknown,
	limit: number,
	projectRoots: readonly string[] = [],
	seen = new WeakSet<object>(),
	depth = 0,
): unknown {
	if (typeof val === "string") return scrubRsiText(val, limit, projectRoots);
	if (val === null || typeof val !== "object") return val;
	if (depth >= 12) return "[Truncated]";
	if (seen.has(val)) return "[Circular]";
	seen.add(val);
	if (Array.isArray(val)) {
		return val.map((item) => scrubRsiValue(item, limit, projectRoots, seen, depth + 1));
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(val)) {
		if (FORBIDDEN_KEYS.has(k)) continue;
		if (SECRET_KEY_RE.test(k) && (typeof v === "string" || typeof v === "number")) {
			out[k] = "[REDACTED]";
		} else {
			out[k] = scrubRsiValue(v, limit, projectRoots, seen, depth + 1);
		}
	}
	return out;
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

export function serializeAuditBundle(bundle: RsiAuditBundle): string {
	const clone: RsiAuditBundle = structuredClone(bundle);
	const trimLists = [
		clone.anomalies.repeatedToolErrors,
		clone.anomalies.shortUtteranceMisroutes,
		clone.anomalies.compactionReworks,
		clone.anomalies.tokenSpikes,
		clone.anomalies.manualOverrides,
		clone.synthesizedCases,
		clone.verifiedPassRuns,
	];
	let json = JSON.stringify(clone);
	while (Buffer.byteLength(json, "utf8") > RSI_MAX_BUNDLE_BYTES) {
		let trimmed = false;
		for (const list of trimLists) {
			if (list.length > 0) {
				list.pop();
				trimmed = true;
			}
		}
		if (!trimmed) break;
		json = JSON.stringify(clone);
	}
	if (Buffer.byteLength(json, "utf8") > RSI_MAX_BUNDLE_BYTES) {
		const trimmedClone: RsiAuditBundle = {
			...clone,
			health: { ...clone.health, topFailingTools: [] },
			memoryGroom: { ...clone.memoryGroom, unsupportedReason: undefined },
		};
		json = JSON.stringify(trimmedClone);
	}
	return json;
}
