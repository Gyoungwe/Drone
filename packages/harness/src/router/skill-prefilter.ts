import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DOMAINS, type TurnGatePolicy } from "@gyoungwe/drone-contracts";
import type { IndexedEntry } from "./classify.ts";
import { fingerprintOf } from "./entries.ts";
import { tokenize } from "./lexical.ts";
import { turnSkillAllow } from "./turn-gate.ts";

export const SKILL_EMBEDDING_DIM = 384;
export const DEFAULT_PREFILTER_THRESHOLD = 15;
export const DEFAULT_PREFILTER_TOP_K = 5;
export const MAX_TURN_DISCLOSED_SKILLS = 8;
export const SKILL_VECTOR_SCORER_CHANNEL = "drone:harness/skill-vector-scorer/v1";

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

export interface SkillVectorScorerRequest {
	readonly v: 1;
	scorer?: SkillVectorScorer;
}

export interface SkillPrefilterOptions {
	readonly domains?: readonly string[];
	readonly query?: string;
	readonly explicitSkills?: readonly string[];
	readonly policy?: TurnGatePolicy;
	readonly threshold?: number;
	readonly topK?: number;
	readonly maxDisclosed?: number;
	readonly scorer?: SkillVectorScorer;
	readonly cache?: SkillEmbeddingCache;
	readonly lexicalWeight?: number;
	readonly vectorWeight?: number;
}
export interface SkillPrefilterResult {
	readonly skills: IndexedEntry[];
	readonly totalCandidates: number;
	readonly prefiltered: boolean;
	readonly mode: "direct" | "bm25" | "hybrid";
	readonly cacheHits: number;
	readonly cacheMisses: number;
}
const DOMAIN_NAME_BY_ID = new Map(DOMAINS.map((domain) => [domain.id, domain.name]));
const CJK_UNIGRAM_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;

export const skillContentHash = (
	entry: Pick<IndexedEntry, "name" | "description" | "brief"> & { readonly fingerprint?: string },
): string => entry.fingerprint || fingerprintOf([entry.name, entry.description, entry.brief]);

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
	const cap = Math.max(1, Math.floor(maxEntries));
	const getValid = (id: string, hash: string): Float32Array | undefined => {
		const hit = store.get(id);
		if (!hit || hit.contentHash !== hash) return undefined;
		return expectedDim > 0 && hit.vector.length !== expectedDim ? undefined : hit.vector;
	};
	return {
		get: getValid,
		set(skillId, contentHash, vector) {
			if (expectedDim > 0 && vector.length !== expectedDim) return;
			if (store.has(skillId)) store.delete(skillId);
			else if (store.size >= cap) {
				const oldest = store.keys().next().value;
				if (oldest !== undefined) store.delete(oldest);
			}
			store.set(skillId, { skillId, contentHash, vector });
		},
		has: (id, hash) => getValid(id, hash) !== undefined,
		delete: (id) => void store.delete(id),
		clear: () => store.clear(),
		get size() {
			return store.size;
		},
	};
}

export function resolveSkillVectorScorer(pi: Pick<ExtensionAPI, "events">): SkillVectorScorer | undefined {
	const request: SkillVectorScorerRequest = { v: 1 };
	pi.events.emit(SKILL_VECTOR_SCORER_CHANNEL, request);
	return request.scorer;
}

const clampBound = (val: number | undefined, fallback: number, min: number, max: number): number =>
	typeof val === "number" && Number.isFinite(val) ? Math.min(max, Math.max(min, Math.floor(val))) : fallback;

function termCounts(tokens: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
	return counts;
}

function computeBm25Scores(candidates: readonly IndexedEntry[], query: string): Map<string, number> {
	const scores = new Map<string, number>();
	const trimmed = query.trim();
	const queryTokens = trimmed ? [...new Set(tokenize(trimmed))] : [];
	if (!queryTokens.length || !candidates.length) return scores;
	const docs = candidates.map((entry) => {
		const name = termCounts(tokenize(entry.name));
		const desc = termCounts(tokenize(`${entry.description} ${entry.brief}`));
		const dom = termCounts(tokenize(`${entry.domain} ${DOMAIN_NAME_BY_ID.get(entry.domain) ?? ""}`));
		const tokenSet = new Set([...name.keys(), ...desc.keys(), ...dom.keys()]);
		return { entry, name, desc, dom, tokenSet, length: Math.max(1, tokenSet.size) };
	});
	const avgLen = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, docs.length);
	const df = new Map(queryTokens.map((t) => [t, docs.filter((d) => d.tokenSet.has(t)).length]));
	const queryLower = trimmed.toLowerCase();
	for (const doc of docs) {
		let score = 0;
		for (const token of queryTokens) {
			const freq =
				((doc.name.get(token) ?? 0) * 3 + (doc.desc.get(token) ?? 0) * 1.5 + (doc.dom.get(token) ?? 0)) *
				(CJK_UNIGRAM_RE.test(token) ? 0.25 : 1);
			if (freq <= 0) continue;
			const idf = Math.log(1 + (docs.length - (df.get(token) ?? 0) + 0.5) / ((df.get(token) ?? 0) + 0.5));
			score += (idf * (freq * 2.2)) / (freq + 1.2 * (0.25 + (0.75 * doc.length) / avgLen));
		}
		if (doc.entry.name.toLowerCase().includes(queryLower)) score += 3;
		else if (`${doc.entry.description} ${doc.entry.brief}`.toLowerCase().includes(queryLower)) score += 1.5;
		scores.set(doc.entry.name, score);
	}
	return scores;
}

function preparePrefilter(entries: readonly IndexedEntry[], options: SkillPrefilterOptions) {
	const threshold = clampBound(options.threshold, DEFAULT_PREFILTER_THRESHOLD, 1, 10_000);
	const maxDisclosed = clampBound(
		options.maxDisclosed,
		MAX_TURN_DISCLOSED_SKILLS,
		1,
		MAX_TURN_DISCLOSED_SKILLS,
	);
	const topK = clampBound(options.topK, DEFAULT_PREFILTER_TOP_K, 1, maxDisclosed);
	const allowed = turnSkillAllow(
		entries.filter((e) => e.kind === "skill"),
		options.policy,
	);
	const byLower = new Map(allowed.map((e) => [e.name.toLowerCase(), e]));
	const guaranteed: IndexedEntry[] = [];
	const seen = new Set<string>();
	for (const raw of options.explicitSkills ?? []) {
		const hit = byLower.get(raw.trim().toLowerCase());
		if (hit && !seen.has(hit.name)) {
			seen.add(hit.name);
			guaranteed.push(hit);
		}
	}
	const domainSet = options.domains?.length ? new Set(options.domains) : undefined;
	const candidates = domainSet ? allowed.filter((e) => domainSet.has(e.domain)) : allowed;
	return {
		candidates,
		guaranteed,
		topK,
		maxDisclosed,
		prefiltered: candidates.length > threshold,
		query: options.query?.trim() ?? "",
	};
}

function mergeTop(
	guaranteed: readonly IndexedEntry[],
	ranked: readonly IndexedEntry[],
	topK: number,
	cap: number,
): IndexedEntry[] {
	const result: IndexedEntry[] = [];
	const seen = new Set<string>();
	for (const entry of guaranteed) {
		if (result.length >= cap || seen.has(entry.name)) continue;
		seen.add(entry.name);
		result.push(entry);
	}
	let picked = 0;
	for (const entry of ranked) {
		if (result.length >= cap || picked >= topK) break;
		if (seen.has(entry.name)) continue;
		seen.add(entry.name);
		result.push(entry);
		picked += 1;
	}
	return result;
}

function rankCombined(
	candidates: readonly IndexedEntry[],
	bm25: ReadonlyMap<string, number>,
	vectors: ReadonlyMap<string, number> | undefined,
	lexW: number,
	vecW: number,
): IndexedEntry[] {
	let maxBm25 = 0;
	for (const v of bm25.values()) if (v > maxBm25) maxBm25 = v;
	return candidates
		.map((entry) => {
			const normBm25 = maxBm25 > 0 ? (bm25.get(entry.name) ?? 0) / maxBm25 : 0;
			const cos = vectors?.get(entry.name);
			return { entry, score: cos !== undefined ? lexW * normBm25 + vecW * ((cos + 1) / 2) : normBm25 };
		})
		.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
		.map((item) => item.entry);
}

function buildPrefilterOutput(
	p: ReturnType<typeof preparePrefilter>,
	ranked: readonly IndexedEntry[],
	mode: SkillPrefilterResult["mode"],
	cacheHits = 0,
	cacheMisses = 0,
): SkillPrefilterResult {
	const limit = mode === "direct" && !p.prefiltered ? p.maxDisclosed : p.topK;
	return {
		skills: mergeTop(p.guaranteed, ranked, limit, p.maxDisclosed),
		totalCandidates: p.candidates.length,
		prefiltered: p.prefiltered,
		mode,
		cacheHits,
		cacheMisses,
	};
}

/** Synchronous L2 skill prefilter (pure BM25, zero async I/O) with Top-5 / <=8 disclosure caps. */
export function prefilterSkillsSync(
	entries: readonly IndexedEntry[],
	options: Omit<SkillPrefilterOptions, "scorer" | "cache"> = {},
): SkillPrefilterResult {
	const p = preparePrefilter(entries, options);
	if (!p.query || !p.candidates.length) return buildPrefilterOutput(p, p.candidates, "direct");
	const ranked = rankCombined(p.candidates, computeBm25Scores(p.candidates, p.query), undefined, 1, 0);
	return buildPrefilterOutput(p, ranked, "bm25");
}

async function scoreVectors(
	candidates: readonly IndexedEntry[],
	queryVec: Float32Array,
	expectedDim: number,
	scorer: SkillVectorScorer,
	cache?: SkillEmbeddingCache,
) {
	const scores = new Map<string, number>();
	let cacheHits = 0;
	let cacheMisses = 0;
	for (const entry of candidates) {
		const hash = skillContentHash(entry);
		let vec = cache?.get(entry.name, hash);
		if (vec) cacheHits += 1;
		else {
			cacheMisses += 1;
			try {
				vec = await scorer.embedSkill(entry);
			} catch {
				vec = undefined;
			}
			if (vec && vec.length === expectedDim) cache?.set(entry.name, hash, vec);
		}
		if (vec && vec.length === expectedDim) scores.set(entry.name, cosineSimilarity(queryVec, vec));
	}
	return { scores, cacheHits, cacheMisses };
}

/** L2 skill-level progressive disclosure prefilter combining BM25 with optional 384-dim cosine scoring. */
export async function prefilterSkills(
	entries: readonly IndexedEntry[],
	options: SkillPrefilterOptions = {},
): Promise<SkillPrefilterResult> {
	const p = preparePrefilter(entries, options);
	if (!p.query || !p.candidates.length) return buildPrefilterOutput(p, p.candidates, "direct");
	const bm25 = computeBm25Scores(p.candidates, p.query);
	const expectedDim = options.scorer?.dimension ?? SKILL_EMBEDDING_DIM;
	let queryVec: Float32Array | undefined;
	if (options.scorer) {
		try {
			queryVec = await options.scorer.embedQuery(p.query);
		} catch {
			queryVec = undefined;
		}
	}
	if (!queryVec || queryVec.length !== expectedDim || !options.scorer) {
		return buildPrefilterOutput(p, rankCombined(p.candidates, bm25, undefined, 1, 0), "bm25");
	}
	const vec = await scoreVectors(p.candidates, queryVec, expectedDim, options.scorer, options.cache);
	const hasVec = vec.scores.size > 0;
	const ranked = rankCombined(
		p.candidates,
		bm25,
		hasVec ? vec.scores : undefined,
		hasVec ? (options.lexicalWeight ?? 0.45) : 1,
		hasVec ? (options.vectorWeight ?? 0.55) : 0,
	);
	return buildPrefilterOutput(p, ranked, hasVec ? "hybrid" : "bm25", vec.cacheHits, vec.cacheMisses);
}
