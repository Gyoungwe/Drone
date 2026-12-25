import { isForbiddenPrototypeKey } from "@gyoungwe/drone-contracts";
import type { IndexedEntry } from "./classify.ts";

export const SKILL_EMBEDDING_DIM = 384;

export interface SkillEmbeddingRecord {
	readonly skillId: string;
	readonly contentHash: string;
	readonly vector: Float32Array;
}

export interface SkillEmbeddingCache {
	get(skillId: string, contentHash: string): Float32Array | undefined;
	set(skillId: string, contentHash: string, vector: Float32Array): void;
	has(skillId: string, contentHash: string): boolean;
	delete(skillId: string): void;
	clear(): void;
	readonly size: number;
}

export interface SkillVectorScorer {
	readonly dimension?: number;
	embedQuery(query: string): Promise<Float32Array | undefined> | Float32Array | undefined;
	embedSkill(
		skill: Pick<IndexedEntry, "name" | "description" | "brief" | "domain">,
	): Promise<Float32Array | undefined> | Float32Array | undefined;
}

export function isFiniteNonZeroVector(vector: Float32Array, expectedDim: number): boolean {
	if (vector.length === 0 || (expectedDim > 0 && vector.length !== expectedDim)) return false;
	let sqNorm = 0;
	for (let i = 0; i < vector.length; i += 1) {
		const v = vector[i] ?? Number.NaN;
		if (!Number.isFinite(v)) return false;
		sqNorm += v * v;
	}
	return sqNorm > 0;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
	if (a.length === 0 || a.length !== b.length) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i += 1) {
		const va = a[i] ?? 0;
		const vb = b[i] ?? 0;
		if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
		dot += va * vb;
		normA += va * va;
		normB += vb * vb;
	}
	return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 0;
}

export function createSkillEmbeddingCache(
	maxEntries = 1024,
	expectedDim = SKILL_EMBEDDING_DIM,
): SkillEmbeddingCache {
	const store = new Map<string, SkillEmbeddingRecord>();
	const cap = Number.isFinite(maxEntries) ? Math.max(1, Math.floor(maxEntries)) : 1024;
	const isSafeId = (id: unknown): id is string =>
		typeof id === "string" && id.length > 0 && !isForbiddenPrototypeKey(id);
	const peekValid = (id: string, hash: string): SkillEmbeddingRecord | undefined => {
		if (!isSafeId(id)) return undefined;
		const hit = store.get(id);
		if (!hit || hit.contentHash !== hash) return undefined;
		return isFiniteNonZeroVector(hit.vector, expectedDim) ? hit : undefined;
	};
	return {
		get(id, hash) {
			const hit = peekValid(id, hash);
			if (!hit) return undefined;
			store.delete(id);
			store.set(id, hit);
			return hit.vector;
		},
		set(skillId, contentHash, vector) {
			if (!isSafeId(skillId) || !contentHash || !isFiniteNonZeroVector(vector, expectedDim)) return;
			if (store.has(skillId)) store.delete(skillId);
			else if (store.size >= cap) {
				const oldest = store.keys().next().value;
				if (oldest !== undefined) store.delete(oldest);
			}
			store.set(skillId, { skillId, contentHash, vector: new Float32Array(vector) });
		},
		has: (id, hash) => peekValid(id, hash) !== undefined,
		delete: (id) => void store.delete(id),
		clear: () => store.clear(),
		get size() {
			return store.size;
		},
	};
}

interface CacheConcurrencyState {
	readonly inFlight: Map<string, Promise<{ readonly vector?: Float32Array; readonly failed: boolean }>>;
	readonly latestHash: Map<string, string>;
}

const cacheConcurrency = new WeakMap<SkillEmbeddingCache, CacheConcurrencyState>();

function getCacheConcurrency(cache: SkillEmbeddingCache): CacheConcurrencyState {
	let state = cacheConcurrency.get(cache);
	if (!state) {
		state = { inFlight: new Map(), latestHash: new Map() };
		cacheConcurrency.set(cache, state);
	}
	return state;
}

function trackLatestHash(map: Map<string, string>, name: string, hash: string): void {
	if (map.has(name)) map.delete(name);
	else if (map.size >= 4096) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(name, hash);
}

/** Resolves a skill embedding with per-cache in-flight deduplication and stale-write protection. */
export async function resolveCachedSkillVector(
	entry: IndexedEntry,
	hash: string,
	expectedDim: number,
	scorer: SkillVectorScorer,
	cache?: SkillEmbeddingCache,
): Promise<{ readonly vector?: Float32Array; readonly hit: boolean; readonly failed: boolean }> {
	const cached = cache?.get(entry.name, hash);
	if (cached) return { vector: cached, hit: true, failed: false };
	if (!cache) {
		try {
			const vec = await scorer.embedSkill(entry);
			return {
				vector: vec && isFiniteNonZeroVector(vec, expectedDim) ? vec : undefined,
				hit: false,
				failed: false,
			};
		} catch {
			return { hit: false, failed: true };
		}
	}
	const state = getCacheConcurrency(cache);
	trackLatestHash(state.latestHash, entry.name, hash);
	const key = `${entry.name}\0${hash}`;
	let pending = state.inFlight.get(key);
	if (!pending) {
		pending = Promise.resolve()
			.then(() => scorer.embedSkill(entry))
			.then((vec) => {
				const valid = vec && isFiniteNonZeroVector(vec, expectedDim) ? new Float32Array(vec) : undefined;
				if (valid && state.latestHash.get(entry.name) === hash) cache.set(entry.name, hash, valid);
				return { vector: valid, failed: false };
			})
			.catch(() => ({ failed: true }))
			.finally(() => {
				if (state.inFlight.get(key) === pending) state.inFlight.delete(key);
			});
		state.inFlight.set(key, pending);
	}
	const settled = await pending;
	return { ...(settled.vector ? { vector: settled.vector } : {}), hit: false, failed: settled.failed };
}
