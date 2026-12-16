import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const DEFAULT_MAX_FULL_HASH_BYTES = 4 * 1024 * 1024;
const DEFAULT_SAMPLE_BYTES = 64 * 1024;
const CHUNK_BYTES = 64 * 1024;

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
export interface CaptureDirManifestOptions {
	readonly projectRoot: string;
	readonly maxFullHashBytes?: number;
	readonly sampleBytes?: number;
}
export interface DirManifestEntry {
	readonly relPath: string;
	readonly size: number;
	readonly mtimeMs: number;
	readonly sampleSha256: string;
	readonly hashMode: "full" | "head_tail_sample";
}
export interface DirManifest {
	readonly capturedAt: string;
	readonly roots: readonly string[];
	readonly entries: Readonly<Record<string, DirManifestEntry>>;
}
export interface DirManifestDiff {
	readonly ok: boolean;
	readonly added: readonly string[];
	readonly modified: readonly string[];
	readonly deleted: readonly string[];
	readonly alerts: readonly string[];
}
export interface ComputeIdempotencyRecord {
	readonly operationId: string;
	readonly ticketId: string;
	readonly planSha256: string;
	readonly jobId: string;
	readonly submittedAt: string;
}
export interface ComputeIdempotencyStore {
	has(operationId: string): boolean;
	get(operationId: string): ComputeIdempotencyRecord | undefined;
	claim(
		record: ComputeIdempotencyRecord,
	):
		| { readonly accepted: true; readonly record: ComputeIdempotencyRecord }
		| { readonly accepted: false; readonly existing: ComputeIdempotencyRecord };
}
interface SavedModeEntry {
	readonly path: string;
	readonly mode: number;
	readonly isDir: boolean;
	readonly depth: number;
}

function isInsideRoot(root: string, target: string): boolean {
	const fold = process.platform === "win32" || process.platform === "darwin";
	const rel = relative(fold ? root.toLowerCase() : root, fold ? target.toLowerCase() : target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveValidatedDir(
	rawDir: string,
	canonicalProjectRoot: string,
): { ok: true; dir: string } | { ok: false; reason: string } {
	const trimmed = rawDir.trim();
	if (!trimmed || trimmed.includes("\0")) return { ok: false, reason: "empty_or_invalid_dir" };
	const resolved = isAbsolute(trimmed) ? resolve(trimmed) : resolve(canonicalProjectRoot, trimmed);
	const st = lstatSync(resolved, { throwIfNoEntry: false });
	if (!st) return { ok: false, reason: `missing_dir:${trimmed}` };
	if (st.isSymbolicLink()) return { ok: false, reason: `symlink_dir_rejected:${trimmed}` };
	if (!st.isDirectory()) return { ok: false, reason: `not_a_directory:${trimmed}` };
	const canonical = realpathSync(resolved);
	return isInsideRoot(canonicalProjectRoot, canonical)
		? { ok: true, dir: canonical }
		: { ok: false, reason: `dir_outside_project:${trimmed}` };
}

function walkTreeNoSymlinks(rootDir: string, depth = 0, out: SavedModeEntry[] = []): SavedModeEntry[] {
	const st = lstatSync(rootDir);
	if (st.isSymbolicLink()) throw new Error(`symlink_entry_rejected:${rootDir}`);
	if (st.isDirectory()) {
		for (const name of readdirSync(rootDir).sort()) {
			const child = join(rootDir, name);
			const childStat = lstatSync(child);
			if (childStat.isSymbolicLink()) throw new Error(`symlink_entry_rejected:${child}`);
			if (childStat.isDirectory()) walkTreeNoSymlinks(child, depth + 1, out);
			else if (childStat.isFile())
				out.push({ path: child, mode: childStat.mode & 0o7777, isDir: false, depth: depth + 1 });
		}
		out.push({ path: rootDir, mode: st.mode & 0o7777, isDir: true, depth });
	}
	return out;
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
	let canonicalProjectRoot: string;
	try {
		canonicalProjectRoot = realpathSync(resolve(options.projectRoot));
	} catch {
		return degradedHandle("invalid_project_root");
	}
	const validatedDirs: string[] = [];
	for (const rawDir of dirs) {
		const check = resolveValidatedDir(rawDir, canonicalProjectRoot);
		if (!check.ok) return degradedHandle(check.reason);
		validatedDirs.push(check.dir);
	}
	const chmodFn = options.chmodSyncImpl ?? chmodSync;
	const applied: SavedModeEntry[] = [];
	try {
		const entries: SavedModeEntry[] = [];
		for (const dir of validatedDirs) walkTreeNoSymlinks(dir, 0, entries);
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

function hashFileBounded(
	filePath: string,
	size: number,
	maxFullHashBytes: number,
	sampleBytes: number,
): { readonly sampleSha256: string; readonly hashMode: "full" | "head_tail_sample" } {
	const hash = createHash("sha256");
	const fd = openSync(filePath, constants.O_RDONLY);
	try {
		if (size <= maxFullHashBytes) {
			const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, size)));
			let pos = 0;
			while (pos < size) {
				const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
				if (n <= 0) break;
				hash.update(buf.subarray(0, n));
				pos += n;
			}
			return { sampleSha256: hash.digest("hex"), hashMode: "full" };
		}
		hash.update(`size:${size}\n`);
		const headBuf = Buffer.allocUnsafe(Math.min(sampleBytes, size));
		const headRead = readSync(fd, headBuf, 0, headBuf.length, 0);
		hash.update(headBuf.subarray(0, headRead));
		const tailStart = Math.max(headRead, size - sampleBytes);
		if (size > tailStart) {
			const tailBuf = Buffer.allocUnsafe(size - tailStart);
			const tailRead = readSync(fd, tailBuf, 0, tailBuf.length, tailStart);
			hash.update(tailBuf.subarray(0, tailRead));
		}
		return { sampleSha256: hash.digest("hex"), hashMode: "head_tail_sample" };
	} finally {
		closeSync(fd);
	}
}

/** L4: Capture bounded streaming/metadata manifest for protected directories without loading large files into RAM. */
export function captureDirManifest(dirs: readonly string[], options: CaptureDirManifestOptions): DirManifest {
	const canonicalProjectRoot = realpathSync(resolve(options.projectRoot));
	const maxFullHashBytes = options.maxFullHashBytes ?? DEFAULT_MAX_FULL_HASH_BYTES;
	const sampleBytes = options.sampleBytes ?? DEFAULT_SAMPLE_BYTES;
	const roots: string[] = [];
	const entries: Record<string, DirManifestEntry> = {};
	for (const rawDir of dirs) {
		const check = resolveValidatedDir(rawDir, canonicalProjectRoot);
		if (!check.ok) throw new Error(`Cannot capture manifest: ${check.reason}`);
		roots.push(check.dir);
		for (const item of walkTreeNoSymlinks(check.dir)) {
			if (item.isDir) continue;
			const st = lstatSync(item.path);
			const relPath = relative(canonicalProjectRoot, item.path).split(sep).join("/");
			const { sampleSha256, hashMode } = hashFileBounded(item.path, st.size, maxFullHashBytes, sampleBytes);
			entries[relPath] = { relPath, size: st.size, mtimeMs: st.mtimeMs, sampleSha256, hashMode };
		}
	}
	return { capturedAt: new Date().toISOString(), roots, entries };
}

/** L4: Compare pre-run and post-run manifests to detect unauthorized additions, modifications, or deletions. */
export function verifyDirManifest(before: DirManifest, after: DirManifest): DirManifestDiff {
	const added: string[] = [];
	const modified: string[] = [];
	const deleted: string[] = [];
	for (const [relPath, next] of Object.entries(after.entries)) {
		const prev = before.entries[relPath];
		if (!prev) added.push(relPath);
		else if (
			prev.size !== next.size ||
			prev.mtimeMs !== next.mtimeMs ||
			prev.hashMode !== next.hashMode ||
			prev.sampleSha256 !== next.sampleSha256
		) {
			modified.push(relPath);
		}
	}
	for (const relPath of Object.keys(before.entries)) {
		if (!Object.hasOwn(after.entries, relPath)) deleted.push(relPath);
	}
	added.sort();
	modified.sort();
	deleted.sort();
	const alerts = [
		...added.map((p) => `L4 alert: unexpected file added in protected directory: ${p}`),
		...modified.map((p) => `L4 alert: protected file modified: ${p}`),
		...deleted.map((p) => `L4 alert: protected file deleted: ${p}`),
	];
	return { ok: alerts.length === 0, added, modified, deleted, alerts };
}

/** L5: Deterministic compute operation idempotency key from ticketId + frozen planSha256. */
export function buildComputeOperationId(ticketId: string, planSha256: string): string {
	const cleanTicket = ticketId.trim();
	const cleanSha = planSha256.trim().toLowerCase();
	if (!cleanTicket || !cleanSha) {
		throw new Error("buildComputeOperationId requires non-empty ticketId and planSha256");
	}
	return `op_${createHash("sha256").update(`${cleanTicket}\0${cleanSha}`).digest("hex").slice(0, 32)}`;
}

/** L5: Local idempotency store preventing duplicate external compute job submissions for the same operationId. */
export function createComputeIdempotencyStore(storePath?: string): ComputeIdempotencyStore {
	const records = new Map<string, ComputeIdempotencyRecord>();
	if (storePath && existsSync(storePath)) {
		try {
			const parsed = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, ComputeIdempotencyRecord>;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				for (const [k, v] of Object.entries(parsed))
					if (v && typeof v.operationId === "string") records.set(k, v);
			}
		} catch {
			// Start clean if local idempotency store cannot be parsed.
		}
	}
	const persist = () => {
		if (!storePath) return;
		mkdirSync(dirname(storePath), { recursive: true });
		const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(records), null, 2)}\n`, "utf8");
		renameSync(tmp, storePath);
	};
	return {
		has: (operationId) => records.has(operationId),
		get: (operationId) => records.get(operationId),
		claim(record) {
			const existing = records.get(record.operationId);
			if (existing) return { accepted: false, existing };
			records.set(record.operationId, record);
			persist();
			return { accepted: true, record };
		},
	};
}
