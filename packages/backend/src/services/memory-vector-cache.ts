import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const MEMORY_VECTOR_DIM = 384;
export const MEMORY_VECTORS_DB_FILENAME = "memory-vectors.sqlite";
const DEFAULT_TIMEOUT_MS = 2_500;
const COLS = "entry_key, layer, project_hash, file, content_hash, fingerprint, dimension, vector, updated_at";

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
	`${layer}:${projectHash}:${file}`;
export const hashMemoryProjectPath = (cwd: string) =>
	cwd ? createHash("sha256").update(cwd).digest("hex").slice(0, 24) : "";
export const hashMemoryContent = (text: string) => createHash("sha256").update(text).digest("hex");

function assertNotSymlink(targetPath: string): void {
	if (lstatSync(targetPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(`Refusing symlinked memory vector path: ${targetPath}`);
	}
}

function toValidFloat32(
	raw: readonly number[] | Float32Array | undefined,
	dim: number,
): Float32Array | undefined {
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
): Promise<{ readonly value?: Awaited<ReturnType<MemoryVectorEmbedFn>>; readonly reason?: string }> {
	if (callerSignal?.aborted) return { reason: "aborted" };
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return { reason: "timeout" };
	const timeoutSig = AbortSignal.timeout(timeoutMs);
	const signal = callerSignal ? AbortSignal.any([timeoutSig, callerSignal]) : timeoutSig;
	try {
		return { value: await embedFn(texts, { role: "passage", signal, timeoutMs }) };
	} catch (err) {
		if (callerSignal?.aborted) return { reason: "aborted" };
		return { reason: timeoutSig.aborted ? "timeout" : classifyError(err, callerSignal) };
	}
}

function parseRow(row: RawRow): CachedMemoryVectorRecord | undefined {
	const layer = row.layer;
	const dim = Number(row.dimension);
	const blob = row.vector;
	if ((layer !== "global" && layer !== "project") || !(blob instanceof Uint8Array)) return undefined;
	if (blob.byteLength !== dim * 4) return undefined;
	const copy = new Uint8Array(blob.byteLength);
	copy.set(blob);
	const vector = toValidFloat32(new Float32Array(copy.buffer), dim);
	if (!vector) return undefined;
	return {
		entryKey: String(row.entry_key),
		layer,
		projectHash: String(row.project_hash),
		file: String(row.file),
		contentHash: String(row.content_hash),
		fingerprint: String(row.fingerprint),
		dimension: dim,
		vector,
		updatedAt: String(row.updated_at),
	};
}

const skipBatch = (cachedCount: number, skippedCount: number, reason: string) =>
	({
		status: "skipped-unavailable",
		indexedCount: 0,
		cachedCount,
		skippedCount,
		reason,
	}) as const satisfies BatchRefreshMemoryVectorsResult;

/** Layer 3 384d Float32 vector cache (PM-474 Data-before-Index, PM-417 zero-idle). */
export class MemoryVectorCache {
	readonly dbPath: string;
	private db: DatabaseSync;

	constructor(agentDir: string) {
		const droneDir = join(agentDir, "drone");
		assertNotSymlink(agentDir);
		assertNotSymlink(droneDir);
		mkdirSync(droneDir, { recursive: true, mode: 0o700 });
		this.dbPath = join(droneDir, MEMORY_VECTORS_DB_FILENAME);
		for (const p of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) assertNotSymlink(p);
		this.db = new DatabaseSync(this.dbPath);
		this.db.exec(
			`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;
			CREATE TABLE IF NOT EXISTS memory_vectors (entry_key TEXT PRIMARY KEY, layer TEXT NOT NULL, project_hash TEXT NOT NULL, file TEXT NOT NULL, content_hash TEXT NOT NULL, fingerprint TEXT NOT NULL, dimension INTEGER NOT NULL, vector BLOB NOT NULL, updated_at TEXT NOT NULL);
			CREATE INDEX IF NOT EXISTS idx_memory_vectors_scope ON memory_vectors (layer, project_hash);`,
		);
		try {
			chmodSync(this.dbPath, 0o600);
		} catch {
			// Best-effort on non-POSIX filesystems.
		}
	}

	get(entryKey: string): CachedMemoryVectorRecord | undefined {
		const row = this.db.prepare(`SELECT ${COLS} FROM memory_vectors WHERE entry_key = ?`).get(entryKey);
		return row ? parseRow(row as RawRow) : undefined;
	}

	listByScope(layer: MemoryVectorLayer, projectHash = ""): CachedMemoryVectorRecord[] {
		const rows = this.db
			.prepare(`SELECT ${COLS} FROM memory_vectors WHERE layer = ? AND project_hash = ?`)
			.all(layer, projectHash) as RawRow[];
		return rows.map(parseRow).filter((r): r is CachedMemoryVectorRecord => r !== undefined);
	}

	upsert(rec: Omit<CachedMemoryVectorRecord, "dimension" | "updatedAt"> & { updatedAt?: string }): void {
		const { vector: v } = rec;
		const blob = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
		const sql = `INSERT INTO memory_vectors (${COLS}) VALUES (?,?,?,?,?,?,?,?,?)
			ON CONFLICT(entry_key) DO UPDATE SET layer=excluded.layer, project_hash=excluded.project_hash,
			file=excluded.file, content_hash=excluded.content_hash, fingerprint=excluded.fingerprint,
			dimension=excluded.dimension, vector=excluded.vector, updated_at=excluded.updated_at`;
		const args = [
			rec.entryKey,
			rec.layer,
			rec.projectHash,
			rec.file,
			rec.contentHash,
			rec.fingerprint,
			v.length,
			blob,
			rec.updatedAt ?? new Date().toISOString(),
		];
		this.db.prepare(sql).run(...args);
	}

	invalidate(entryKey: string): boolean {
		const res = this.db.prepare("DELETE FROM memory_vectors WHERE entry_key = ?").run(entryKey);
		return Number(res.changes) > 0;
	}

	invalidateByFile(layer: MemoryVectorLayer, projectHash: string, file: string): boolean {
		return this.invalidate(buildMemoryVectorKey(layer, projectHash, file));
	}

	pruneScope(layer: MemoryVectorLayer, projectHash: string, liveFiles: ReadonlySet<string>): number {
		let removed = 0;
		for (const row of this.listByScope(layer, projectHash)) {
			if (!liveFiles.has(row.file) && this.invalidate(row.entryKey)) removed += 1;
		}
		return removed;
	}

	private collectStale(entries: readonly MemoryVectorEntryInput[], dim: number, defaultFp: string) {
		const stale: StaleItem[] = [];
		let cachedCount = 0;
		let skippedCount = 0;
		for (const entry of entries) {
			const projectHash = entry.layer === "project" ? (entry.projectHash ?? "") : "";
			const entryKey = buildMemoryVectorKey(entry.layer, projectHash, entry.file);
			const trimmed = entry.text.trim();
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
		let indexedCount = 0;
		let skippedCount = 0;
		for (let i = 0; i < stale.length; i += 1) {
			const item = stale[i];
			const vec = toValidFloat32(vectors?.[i], dim);
			if (!item || !vec) {
				skippedCount += 1;
				continue;
			}
			try {
				const { entryKey, projectHash, contentHash, expectedFp, entry } = item;
				this.upsert({
					entryKey,
					layer: entry.layer,
					projectHash,
					file: entry.file,
					contentHash,
					fingerprint: expectedFp || fb,
					vector: vec,
				});
				indexedCount += 1;
			} catch {
				skippedCount += 1;
			}
		}
		return { indexedCount, skippedCount };
	}

	async refreshMemoryVector(
		entry: MemoryVectorEntryInput,
		embedFn: MemoryVectorEmbedFn | undefined,
		options: RefreshMemoryVectorOptions = {},
	): Promise<RefreshMemoryVectorResult> {
		const projectHash = entry.layer === "project" ? (entry.projectHash ?? "") : "";
		const entryKey = buildMemoryVectorKey(entry.layer, projectHash, entry.file);
		if (!entry.text.trim()) {
			return { status: "skipped-unavailable", entryKey, reason: "empty-content" };
		}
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
		if (options.signal?.aborted) return skipBatch(0, entries.length, "aborted");
		const dim = options.expectedDimension ?? MEMORY_VECTOR_DIM;
		let part: ReturnType<MemoryVectorCache["collectStale"]>;
		try {
			part = this.collectStale(entries, dim, options.fingerprint ?? "");
		} catch (err) {
			return skipBatch(0, entries.length, classifyError(err, options.signal));
		}
		const { stale, cachedCount, skippedCount } = part;
		if (stale.length === 0) return { status: "indexed", indexedCount: 0, cachedCount, skippedCount };
		if (!embedFn) return skipBatch(cachedCount, skippedCount + stale.length, "embedder-unavailable");
		const texts = stale.map((s) => s.trimmed);
		const out = await callEmbedWithBudget(
			embedFn,
			texts,
			options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			options.signal,
		);
		if (!out.value)
			return skipBatch(cachedCount, skippedCount + stale.length, out.reason ?? "embedder-unavailable");
		const fb = out.value.fingerprint || out.value.model || `dim:${dim}`;
		const res = this.persistBatch(stale, out.value.vectors, dim, fb);
		const ok = res.indexedCount > 0 || cachedCount > 0;
		return {
			status: ok ? "indexed" : "skipped-unavailable",
			indexedCount: res.indexedCount,
			cachedCount,
			skippedCount: skippedCount + res.skippedCount,
			...(!ok ? { reason: "invalid-vector" } : {}),
		};
	}

	close(): void {
		this.db.close();
	}
}
