import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { foldProjectPath, normalizeProjectPathSync } from "../project/project-path";
import { assertNotSymlinkPath, sha256Hex } from "./memory-fallback-fs";

export const MEMORY_VECTOR_DIM = 384;
export const MEMORY_VECTORS_DB_FILENAME = "memory-vectors.sqlite";
const DEFAULT_TIMEOUT_MS = 2_500;
const COLS = "entry_key, layer, project_hash, file, content_hash, fingerprint, dimension, vector, updated_at";
const UPSERT_SQL = `INSERT INTO memory_vectors (${COLS}) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(entry_key) DO UPDATE SET layer=excluded.layer, project_hash=excluded.project_hash, file=excluded.file, content_hash=excluded.content_hash, fingerprint=excluded.fingerprint, dimension=excluded.dimension, vector=excluded.vector, updated_at=excluded.updated_at`;
const INIT_SQL = `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;
CREATE TABLE IF NOT EXISTS memory_vectors (entry_key TEXT PRIMARY KEY, layer TEXT NOT NULL, project_hash TEXT NOT NULL, file TEXT NOT NULL, content_hash TEXT NOT NULL, fingerprint TEXT NOT NULL, dimension INTEGER NOT NULL, vector BLOB NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_memory_vectors_scope ON memory_vectors (layer, project_hash);`;

export type MemoryVectorLayer = "global" | "project";
export type MemoryVectorEmbedFn = (
	texts: readonly string[],
	options?: {
		readonly role?: "query" | "passage";
		readonly signal?: AbortSignal;
		readonly timeoutMs?: number;
	},
) => Promise<{
	readonly vectors: readonly (readonly number[] | Float32Array)[];
	readonly dimension?: number;
	readonly model?: string;
	readonly fingerprint?: string;
}>;
export interface MemoryVectorEntryInput {
	readonly layer: MemoryVectorLayer;
	readonly projectHash?: string;
	readonly file: string;
	readonly text: string;
	readonly contentHash?: string;
	readonly fingerprint?: string;
}
export interface CachedMemoryVectorRecord {
	readonly entryKey: string;
	readonly layer: MemoryVectorLayer;
	readonly projectHash: string;
	readonly file: string;
	readonly contentHash: string;
	readonly fingerprint: string;
	readonly dimension: number;
	readonly vector: Float32Array;
	readonly updatedAt: string;
}
export interface RefreshMemoryVectorOptions {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly expectedDimension?: number;
	readonly fingerprint?: string;
}
export interface RefreshMemoryVectorResult {
	readonly status: "indexed" | "skipped-unavailable";
	readonly entryKey: string;
	readonly cached?: boolean;
	readonly reason?: string;
}
export interface BatchRefreshMemoryVectorsResult {
	readonly status: "indexed" | "skipped-unavailable";
	readonly indexedCount: number;
	readonly cachedCount: number;
	readonly skippedCount: number;
	readonly reason?: string;
}
type RawRow = Record<string, unknown>;
type StaleItem = {
	entry: MemoryVectorEntryInput;
	projectHash: string;
	entryKey: string;
	trimmed: string;
	contentHash: string;
	expectedFp: string;
};

export const buildMemoryVectorKey = (layer: MemoryVectorLayer, projectHash: string, file: string) =>
	`${layer}:${projectHash}:${file.normalize("NFC")}`;
const WIN_ABS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/;
export function hashMemoryProjectPath(cwd: string): string {
	const trimmed = cwd.trim();
	if (!trimmed) return "";
	const platform: NodeJS.Platform = WIN_ABS_PATH_RE.test(trimmed) ? "win32" : process.platform;
	const normalized =
		normalizeProjectPathSync(trimmed, { platform }) ||
		foldProjectPath(trimmed, { platform }) ||
		trimmed.normalize("NFC");
	return sha256Hex(normalized).slice(0, 24);
}
export const hashMemoryContent = (text: string) => sha256Hex(text);
function toValidFloat32(raw: readonly number[] | Float32Array | undefined, dim: number) {
	if (!raw || raw.length !== dim || dim <= 0) return undefined;
	const out = raw instanceof Float32Array ? new Float32Array(raw) : new Float32Array(dim);
	let sq = 0;
	for (let i = 0; i < dim; i += 1) {
		const v = raw[i] ?? Number.NaN;
		if (!Number.isFinite(v)) return undefined;
		if (!(raw instanceof Float32Array)) out[i] = v;
		sq += v * v;
	}
	return sq > 0 ? out : undefined;
}
function classifyError(err: unknown, signal?: AbortSignal): string {
	if (signal?.aborted) return "aborted";
	if (!(err instanceof Error)) return "embedder-error";
	if (err.name === "TimeoutError" || /timeout|timed out/i.test(err.message)) return "timeout";
	if (err.name === "AbortError") return "aborted";
	return err.message.split(/[\r\n]/, 1)[0]?.slice(0, 120) || "embedder-error";
}

async function callEmbedWithBudget(
	embedFn: MemoryVectorEmbedFn,
	texts: readonly string[],
	timeoutMs: number,
	callerSignal?: AbortSignal,
) {
	if (callerSignal?.aborted) return { reason: "aborted" };
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return { reason: "timeout" };
	const ac = new AbortController();
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const onAbort = () => ac.abort(callerSignal?.reason);
	callerSignal?.addEventListener("abort", onAbort, { once: true });
	try {
		const work = Promise.resolve().then(() =>
			embedFn(texts, { role: "passage", signal: ac.signal, timeoutMs }),
		);
		void work.catch(() => undefined);
		const guard = new Promise<never>((_r, reject) => {
			timer = setTimeout(() => {
				timedOut = true;
				ac.abort(new Error("timeout"));
			}, timeoutMs);
			timer.unref?.();
			ac.signal.addEventListener("abort", () => reject(new Error(timedOut ? "timeout" : "aborted")), {
				once: true,
			});
		});
		return { value: await Promise.race([work, guard]) };
	} catch (err) {
		return {
			reason: callerSignal?.aborted ? "aborted" : timedOut ? "timeout" : classifyError(err, callerSignal),
		};
	} finally {
		if (timer) clearTimeout(timer);
		callerSignal?.removeEventListener("abort", onAbort);
	}
}
function parseRow(row: RawRow): CachedMemoryVectorRecord | undefined {
	const [layer, dim, blob] = [row.layer, Number(row.dimension), row.vector];
	if (
		(layer !== "global" && layer !== "project") ||
		!(blob instanceof Uint8Array) ||
		blob.byteLength !== dim * 4
	)
		return undefined;
	const vector = toValidFloat32(new Float32Array(new Uint8Array(blob).buffer), dim);
	if (!vector) return undefined;
	const [entryKey, projectHash, file] = [String(row.entry_key), String(row.project_hash), String(row.file)];
	const [contentHash, fingerprint, updatedAt] = [
		String(row.content_hash),
		String(row.fingerprint),
		String(row.updated_at),
	];
	return { entryKey, layer, projectHash, file, contentHash, fingerprint, dimension: dim, vector, updatedAt };
}
const skipBatch = (
	cachedCount: number,
	skippedCount: number,
	reason: string,
): BatchRefreshMemoryVectorsResult => ({
	status: "skipped-unavailable",
	indexedCount: 0,
	cachedCount,
	skippedCount,
	reason,
});

/** Layer 3 384d Float32 vector cache (PM-474 Data-before-Index, PM-417 zero-idle). */
export class MemoryVectorCache {
	readonly dbPath: string;
	private db: DatabaseSync;
	private closed = false;

	constructor(agentDir: string) {
		const droneDir = join(agentDir, "drone");
		assertNotSymlinkPath(agentDir, true);
		assertNotSymlinkPath(droneDir, true);
		mkdirSync(droneDir, { recursive: true, mode: 0o700 });
		this.dbPath = join(droneDir, MEMORY_VECTORS_DB_FILENAME);
		for (const p of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) assertNotSymlinkPath(p, false);
		this.db = new DatabaseSync(this.dbPath);
		this.db.exec(INIT_SQL);
		try {
			chmodSync(this.dbPath, 0o600);
		} catch {
			void 0;
		}
	}
	private safe<T>(fallback: T, fn: () => T): T {
		if (this.closed) return fallback;
		try {
			return fn();
		} catch {
			return fallback;
		}
	}
	get(entryKey: string) {
		return this.safe(undefined, () => {
			const row = this.db.prepare(`SELECT ${COLS} FROM memory_vectors WHERE entry_key = ?`).get(entryKey);
			return row ? parseRow(row as RawRow) : undefined;
		});
	}
	listByScope(layer: MemoryVectorLayer, projectHash = "") {
		return this.safe<CachedMemoryVectorRecord[]>([], () => {
			const q = `SELECT ${COLS} FROM memory_vectors WHERE layer = ? AND project_hash = ?`;
			const rows = this.db.prepare(q).all(layer, projectHash) as RawRow[];
			return rows.map(parseRow).filter((r): r is CachedMemoryVectorRecord => r !== undefined);
		});
	}
	upsert(r: Omit<CachedMemoryVectorRecord, "dimension" | "updatedAt"> & { updatedAt?: string }): void {
		if (this.closed) throw new Error("MemoryVectorCache is closed");
		const v = r.vector;
		const blob = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
		const ts = r.updatedAt ?? new Date().toISOString();
		const normFile = r.file.normalize("NFC");
		const s = this.db.prepare(UPSERT_SQL);
		s.run(
			r.entryKey.normalize("NFC"),
			r.layer,
			r.projectHash,
			normFile,
			r.contentHash,
			r.fingerprint,
			v.length,
			blob,
			ts,
		);
	}
	invalidate(entryKey: string): boolean {
		return this.safe(false, () => {
			const res = this.db.prepare("DELETE FROM memory_vectors WHERE entry_key = ?").run(entryKey);
			return Number(res.changes) > 0;
		});
	}
	invalidateByFile(layer: MemoryVectorLayer, projectHash: string, file: string): boolean {
		return this.invalidate(buildMemoryVectorKey(layer, projectHash, file));
	}
	pruneScope(layer: MemoryVectorLayer, projectHash: string, liveFiles: ReadonlySet<string>): number {
		const liveNfc = new Set([...liveFiles].map((f) => f.normalize("NFC")));
		let removed = 0;
		for (const r of this.listByScope(layer, projectHash))
			if (!liveNfc.has(r.file.normalize("NFC")) && this.invalidate(r.entryKey)) removed += 1;
		return removed;
	}
	private collectStale(entries: readonly MemoryVectorEntryInput[], dim: number, defaultFp: string) {
		const stale: StaleItem[] = [];
		let [cachedCount, skippedCount] = [0, 0];
		for (const entry of entries) {
			const projectHash = entry.layer === "project" ? (entry.projectHash ?? "") : "";
			const [entryKey, trimmed] = [
				buildMemoryVectorKey(entry.layer, projectHash, entry.file),
				entry.text.trim(),
			];
			if (!trimmed) {
				skippedCount += 1;
				continue;
			}
			const contentHash = entry.contentHash ?? hashMemoryContent(trimmed);
			const expectedFp = entry.fingerprint ?? defaultFp;
			const cur = this.get(entryKey);
			const hit = cur && cur.contentHash === contentHash && cur.dimension === dim;
			if (hit && (!expectedFp || cur.fingerprint === expectedFp)) cachedCount += 1;
			else stale.push({ entry, projectHash, entryKey, trimmed, contentHash, expectedFp });
		}
		return { stale, cachedCount, skippedCount };
	}
	private persistBatch(
		stale: readonly StaleItem[],
		vectors: readonly (readonly number[] | Float32Array)[] | undefined,
		dim: number,
		fb: string,
	) {
		let [indexedCount, skippedCount] = [0, 0];
		for (let i = 0; i < stale.length; i += 1) {
			const [s, vec] = [stale[i], toValidFloat32(vectors?.[i], dim)];
			if (!s || !vec) {
				skippedCount += 1;
				continue;
			}
			const { entryKey, projectHash, contentHash, expectedFp, entry } = s;
			const ok = this.safe(false, () => {
				this.upsert({
					entryKey,
					layer: entry.layer,
					projectHash,
					file: entry.file,
					contentHash,
					fingerprint: expectedFp || fb,
					vector: vec,
				});
				return true;
			});
			if (ok) indexedCount += 1;
			else skippedCount += 1;
		}
		return { indexedCount, skippedCount };
	}
	async refreshMemoryVector(
		entry: MemoryVectorEntryInput,
		embedFn: MemoryVectorEmbedFn | undefined,
		options: RefreshMemoryVectorOptions = {},
	): Promise<RefreshMemoryVectorResult> {
		const pHash = entry.layer === "project" ? (entry.projectHash ?? "") : "";
		const entryKey = buildMemoryVectorKey(entry.layer, pHash, entry.file);
		if (this.closed) return { status: "skipped-unavailable", entryKey, reason: "closed" };
		if (!entry.text.trim()) return { status: "skipped-unavailable", entryKey, reason: "empty-content" };
		const res = await this.refreshMemoryVectorsBatch([entry], embedFn, options);
		if (res.status === "indexed") return { status: "indexed", entryKey, cached: res.cachedCount > 0 };
		return { status: "skipped-unavailable", entryKey, reason: res.reason ?? "embedder-unavailable" };
	}
	async refreshMemoryVectorsBatch(
		entries: readonly MemoryVectorEntryInput[],
		embedFn: MemoryVectorEmbedFn | undefined,
		options: RefreshMemoryVectorOptions = {},
	): Promise<BatchRefreshMemoryVectorsResult> {
		if (entries.length === 0) return { status: "indexed", indexedCount: 0, cachedCount: 0, skippedCount: 0 };
		if (this.closed) return skipBatch(0, entries.length, "closed");
		if (options.signal?.aborted) return skipBatch(0, entries.length, "aborted");
		const dim = options.expectedDimension ?? MEMORY_VECTOR_DIM;
		const { stale, cachedCount, skippedCount } = this.collectStale(entries, dim, options.fingerprint ?? "");
		if (stale.length === 0) return { status: "indexed", indexedCount: 0, cachedCount, skippedCount };
		if (!embedFn) return skipBatch(cachedCount, skippedCount + stale.length, "embedder-unavailable");
		const texts = stale.map((s) => s.trimmed);
		const out = await callEmbedWithBudget(
			embedFn,
			texts,
			options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			options.signal,
		);
		if (this.closed) return skipBatch(cachedCount, skippedCount + stale.length, "closed");
		if (!out.value)
			return skipBatch(cachedCount, skippedCount + stale.length, out.reason ?? "embedder-unavailable");
		const res = this.persistBatch(
			stale,
			out.value.vectors,
			dim,
			out.value.fingerprint || out.value.model || `dim:${dim}`,
		);
		const ok = res.indexedCount > 0 || cachedCount > 0;
		const extra = ok ? {} : { reason: "invalid-vector" };
		return {
			status: ok ? "indexed" : "skipped-unavailable",
			indexedCount: res.indexedCount,
			cachedCount,
			skippedCount: skippedCount + res.skippedCount,
			...extra,
		};
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		try {
			this.db.close();
		} catch {
			void 0;
		}
	}
}
