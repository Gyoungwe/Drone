import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface CachedSessionEntry {
	readonly sessionId: string;
	readonly sessionFile: string;
	readonly cwd: string;
	readonly name?: string;
	readonly isSubagent: boolean;
	readonly messageCount: number;
	readonly createdAt: number;
	readonly modifiedAt: number;
}

interface CacheSnapshot {
	readonly agentDir: string;
	readonly fingerprint: string;
	readonly populatedAt: number;
	readonly entries: readonly CachedSessionEntry[];
	readonly byId: ReadonlyMap<string, CachedSessionEntry>;
}

const DEFAULT_TTL_MS = 8_000;
const MISS_REFRESH_GUARD_MS = 250;

function statStamp(path: string): string {
	const st = statSync(path, { throwIfNoEntry: false });
	return st ? `${st.mtimeMs}:${st.size}` : "-";
}

function probeSessionBucket(path: string): string {
	const st = statSync(path, { throwIfNoEntry: false });
	if (!st) return "-";
	if (!st.isDirectory()) return `${st.mtimeMs}:${st.size}`;
	let files: string[];
	try {
		files = readdirSync(path);
	} catch {
		return `${st.mtimeMs}:err`;
	}
	const parts = [`${st.mtimeMs}:${files.length}`];
	for (const file of files) {
		if (!file.endsWith(".jsonl")) continue;
		parts.push(`${file}=${statStamp(join(path, file))}`);
	}
	return parts.join(";");
}

function probeDirTree(dir: string): string {
	const root = statSync(dir, { throwIfNoEntry: false });
	if (!root?.isDirectory()) return "-";
	let children: string[];
	try {
		children = readdirSync(dir);
	} catch {
		return `${root.mtimeMs}:err`;
	}
	const parts = [`${root.mtimeMs}:${children.length}`];
	for (const name of children) {
		parts.push(`${name}=${probeSessionBucket(join(dir, name))}`);
	}
	return parts.join(",");
}

export function probeSessionsFingerprint(agentDir: string): string {
	return `${agentDir}|${probeDirTree(join(agentDir, "sessions"))}|${probeDirTree(join(agentDir, "sessions-subagents"))}`;
}

/**
 * In-memory session index with TTL, directory mtime probe, O(1) lookup,
 * in-flight promise coalescing, and generation-guarded invalidation.
 */
export class SessionListCache {
	private snapshot: CacheSnapshot | null = null;
	private inFlight: {
		agentDir: string;
		fingerprint: string;
		generation: number;
		promise: Promise<CacheSnapshot>;
	} | null = null;
	private generation = 0;

	constructor(
		private readonly ttlMs = DEFAULT_TTL_MS,
		private readonly now: () => number = () => Date.now(),
		private readonly probeFingerprint: (agentDir: string) => string = probeSessionsFingerprint,
	) {}

	invalidate(): void {
		this.generation += 1;
		this.snapshot = null;
		this.inFlight = null;
	}

	private isFresh(snap: CacheSnapshot, agentDir: string, fingerprint: string): boolean {
		return (
			snap.agentDir === agentDir &&
			snap.fingerprint === fingerprint &&
			this.now() - snap.populatedAt < this.ttlMs
		);
	}

	private loadSnapshot(
		agentDir: string,
		fingerprint: string,
		loader: () => Promise<readonly CachedSessionEntry[]>,
	): Promise<CacheSnapshot> {
		if (
			this.inFlight &&
			this.inFlight.agentDir === agentDir &&
			this.inFlight.fingerprint === fingerprint &&
			this.inFlight.generation === this.generation
		) {
			return this.inFlight.promise;
		}
		const gen = this.generation;
		const promise = (async (): Promise<CacheSnapshot> => {
			const entries = await loader();
			const byId = new Map<string, CachedSessionEntry>();
			for (const entry of entries) byId.set(entry.sessionId, entry);
			const next: CacheSnapshot = {
				agentDir,
				fingerprint,
				populatedAt: this.now(),
				entries,
				byId,
			};
			if (this.generation === gen) {
				this.snapshot = next;
			}
			return next;
		})().finally(() => {
			if (this.inFlight?.promise === promise) {
				this.inFlight = null;
			}
		});
		this.inFlight = { agentDir, fingerprint, generation: gen, promise };
		return promise;
	}

	async getAll(
		agentDir: string,
		loader: () => Promise<readonly CachedSessionEntry[]>,
	): Promise<readonly CachedSessionEntry[]> {
		const fingerprint = this.probeFingerprint(agentDir);
		if (this.snapshot && this.isFresh(this.snapshot, agentDir, fingerprint)) {
			return this.snapshot.entries;
		}
		const loaded = await this.loadSnapshot(agentDir, fingerprint, loader);
		return loaded.entries;
	}

	async find(
		agentDir: string,
		sessionId: string,
		loader: () => Promise<readonly CachedSessionEntry[]>,
	): Promise<CachedSessionEntry | undefined> {
		const fingerprint = this.probeFingerprint(agentDir);
		if (this.snapshot && this.isFresh(this.snapshot, agentDir, fingerprint)) {
			const hit = this.snapshot.byId.get(sessionId);
			if (hit) return hit;
			if (this.now() - this.snapshot.populatedAt < MISS_REFRESH_GUARD_MS) {
				return undefined;
			}
		}
		const loaded = await this.loadSnapshot(agentDir, fingerprint, loader);
		return loaded.byId.get(sessionId);
	}
}
