import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { realpathNative, resolveValidatedDir } from "./run-dir-protection";

const DEFAULT_MAX_FULL_HASH_BYTES = 4 * 1024 * 1024;
const DEFAULT_SAMPLE_BYTES = 64 * 1024;
const CHUNK_BYTES = 64 * 1024;
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OPEN_NOFOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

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
	readonly hashMode: "full" | "head_tail_sample" | "symlink";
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

function readRangeIntoHash(
	fd: number,
	hash: ReturnType<typeof createHash>,
	start: number,
	len: number,
): void {
	const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, len)));
	let remaining = len;
	let pos = start;
	while (remaining > 0) {
		const n = readSync(fd, buf, 0, Math.min(buf.length, remaining), pos);
		if (n <= 0) break;
		hash.update(buf.subarray(0, n));
		pos += n;
		remaining -= n;
	}
}

function hashFileBounded(
	filePath: string,
	maxFullHashBytes: number,
	sampleBytes: number,
): {
	readonly size: number;
	readonly mtimeMs: number;
	readonly sampleSha256: string;
	readonly hashMode: "full" | "head_tail_sample";
} {
	const hash = createHash("sha256");
	const fd = openSync(filePath, constants.O_RDONLY | OPEN_NOFOLLOW);
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error(`non_regular_file:${filePath}`);
		const size = st.size;
		if (size <= maxFullHashBytes) {
			readRangeIntoHash(fd, hash, 0, size);
			return { size, mtimeMs: st.mtimeMs, sampleSha256: hash.digest("hex"), hashMode: "full" };
		}
		const boundedSample = Math.max(1, Math.floor(sampleBytes));
		hash.update(`size:${size}\n`);
		const headLen = Math.min(boundedSample, size);
		readRangeIntoHash(fd, hash, 0, headLen);
		const tailStart = Math.max(headLen, size - boundedSample);
		if (size > tailStart) readRangeIntoHash(fd, hash, tailStart, size - tailStart);
		return { size, mtimeMs: st.mtimeMs, sampleSha256: hash.digest("hex"), hashMode: "head_tail_sample" };
	} finally {
		closeSync(fd);
	}
}

function walkManifestDir(
	dir: string,
	canonicalProjectRoot: string,
	maxFullHashBytes: number,
	sampleBytes: number,
	entries: Record<string, DirManifestEntry>,
): void {
	for (const name of readdirSync(dir).sort()) {
		const child = join(dir, name);
		const st = lstatSync(child);
		const relPath = relative(canonicalProjectRoot, child).split(sep).join("/");
		if (st.isSymbolicLink()) {
			const linkTarget = readlinkSync(child);
			const sampleSha256 = createHash("sha256").update(`symlink:${linkTarget}`).digest("hex");
			entries[relPath] = { relPath, size: st.size, mtimeMs: st.mtimeMs, sampleSha256, hashMode: "symlink" };
		} else if (st.isDirectory()) {
			walkManifestDir(child, canonicalProjectRoot, maxFullHashBytes, sampleBytes, entries);
		} else if (st.isFile()) {
			const hashed = hashFileBounded(child, maxFullHashBytes, sampleBytes);
			entries[relPath] = { relPath, ...hashed };
		}
	}
}

/** L4: Capture bounded streaming/metadata manifest for protected directories without loading large files into RAM. */
export function captureDirManifest(dirs: readonly string[], options: CaptureDirManifestOptions): DirManifest {
	const rawProjectRoot = resolve(options.projectRoot);
	const canonicalProjectRoot = realpathNative(rawProjectRoot);
	const maxFullHashBytes = options.maxFullHashBytes ?? DEFAULT_MAX_FULL_HASH_BYTES;
	const sampleBytes = options.sampleBytes ?? DEFAULT_SAMPLE_BYTES;
	const roots: string[] = [];
	const entries: Record<string, DirManifestEntry> = {};
	for (const rawDir of dirs) {
		const check = resolveValidatedDir(rawDir, canonicalProjectRoot, rawProjectRoot);
		if (!check.ok) throw new Error(`Cannot capture manifest: ${check.reason}`);
		roots.push(check.dir);
		walkManifestDir(check.dir, canonicalProjectRoot, maxFullHashBytes, sampleBytes, entries);
	}
	return { capturedAt: new Date().toISOString(), roots, entries };
}

/** L4: Compare pre-run and post-run manifests to detect unauthorized additions, modifications, symlink replacements, or deletions. */
export function verifyDirManifest(before: DirManifest, after: DirManifest): DirManifestDiff {
	const added: string[] = [];
	const modified: string[] = [];
	const deleted: string[] = [];
	const alerts: string[] = [];
	for (const [relPath, next] of Object.entries(after.entries)) {
		const prev = before.entries[relPath];
		if (!prev) {
			added.push(relPath);
		} else if (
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
	for (const p of added) {
		const kind = after.entries[p]?.hashMode === "symlink" ? "symlink" : "file";
		alerts.push(`L4 alert: unexpected ${kind} added in protected directory: ${p}`);
	}
	for (const p of modified) {
		const replacedBySymlink =
			before.entries[p]?.hashMode !== "symlink" && after.entries[p]?.hashMode === "symlink";
		alerts.push(
			replacedBySymlink
				? `L4 alert: protected file replaced with symlink: ${p}`
				: `L4 alert: protected file modified: ${p}`,
		);
	}
	for (const p of deleted) alerts.push(`L4 alert: protected file deleted: ${p}`);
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
			const parsed = JSON.parse(readFileSync(storePath, "utf8"), (k, v) =>
				UNSAFE_JSON_KEYS.has(k) ? undefined : v,
			) as Record<string, ComputeIdempotencyRecord>;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				for (const [k, v] of Object.entries(parsed))
					if (v && typeof v.operationId === "string" && v.operationId.trim()) records.set(k, v);
			}
		} catch {
			// Start clean if local idempotency store cannot be parsed.
		}
	}
	const persist = () => {
		if (!storePath) return;
		mkdirSync(dirname(storePath), { recursive: true });
		const tmp = `${storePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(records), null, 2)}\n`, "utf8");
		renameSync(tmp, storePath);
	};
	return {
		has: (operationId) => records.has(operationId),
		get: (operationId) => records.get(operationId),
		claim(record) {
			if (!record.operationId?.trim()) throw new Error("operationId is required");
			const existing = records.get(record.operationId);
			if (existing) return { accepted: false, existing };
			records.set(record.operationId, record);
			try {
				persist();
			} catch (error) {
				records.delete(record.operationId);
				throw error;
			}
			return { accepted: true, record };
		},
	};
}
