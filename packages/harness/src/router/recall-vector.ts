import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bm25Scores, lexicalCoverage } from "./lexical.ts";
import { doubleScrubRecall, type RecallCandidateItem } from "./recall-types.ts";
import { cosineSimilarity, SKILL_EMBEDDING_DIM, type SkillVectorScorer } from "./skill-prefilter.ts";

export const LOCAL_EMBED_BRIDGE_CHANNEL = "drone:harness/local-embed/v1";
export const MEMORY_ACCESS_RECORD_CHANNEL = "drone:harness/memory-access/v1";
export const DEFAULT_RECALL_RRF_K = 60;
export const RECALL_VECTOR_EMBED_DIM = SKILL_EMBEDDING_DIM;
export const RECALL_VECTOR_DUAL_SIGNAL_FLOOR = 0.35;

export interface RecallVectorEmbedder {
	readonly dimension?: number;
	embedTexts(
		texts: readonly string[],
		options?: {
			readonly role?: "query" | "passage";
			readonly signal?: AbortSignal;
			readonly timeoutMs?: number;
		},
	): Promise<{
		readonly vectors: readonly (readonly number[] | Float32Array)[];
		readonly dimension?: number;
		readonly model?: string;
	}>;
}

export interface RecallVectorEmbedderRequest {
	readonly v: 1;
	embedder?: RecallVectorEmbedder;
}

export interface MemoryAccessRecordEvent {
	readonly v: 1;
	readonly keys: readonly string[];
	readonly candidates: readonly RecallCandidateItem[];
}

export interface RecallVectorDiagnostics {
	readonly mode: "hybrid" | "lexical";
	readonly degradedToLexical: boolean;
	readonly embeddingUnavailableReason?: string;
	readonly vectorScoredCount: number;
}

export interface RecallCoarseRankResult {
	readonly candidates: RecallCandidateItem[];
	readonly diagnostics: RecallVectorDiagnostics;
}

export interface HybridCoarseRankOptions {
	readonly limit?: number;
	readonly embedder?: RecallVectorEmbedder;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly rrfK?: number;
}

/** Resolves the host-injected 384-dim local embedder over `pi.events`, if registered. */
export function resolveRecallVectorEmbedder(
	pi: Pick<ExtensionAPI, "events">,
): RecallVectorEmbedder | undefined {
	const request: RecallVectorEmbedderRequest = { v: 1 };
	try {
		pi.events.emit(LOCAL_EMBED_BRIDGE_CHANNEL, request);
	} catch {
		return undefined;
	}
	return request.embedder;
}

/** Extracts unique memory keys from recalled candidates and notifies host access-stats listeners. */
export function recordRecalledMemoryAccess(
	pi: Pick<ExtensionAPI, "events">,
	candidates: readonly RecallCandidateItem[],
	callback?: (keys: readonly string[]) => Promise<void> | void,
): void {
	if (candidates.length === 0) return;
	const keys = [...new Set(candidates.map((item) => item.path?.trim() || item.id.trim()).filter(Boolean))];
	if (keys.length === 0) return;
	if (callback) {
		try {
			void Promise.resolve(callback(keys)).catch(() => undefined);
		} catch {
			// Access-frequency telemetry must never block turn recall.
		}
	}
	try {
		const payload: MemoryAccessRecordEvent = { v: 1, keys, candidates };
		pi.events.emit(MEMORY_ACCESS_RECORD_CHANNEL, payload);
	} catch {
		// Isolate listener errors.
	}
}

function toFiniteFloat32(
	raw: readonly number[] | Float32Array | undefined,
	expectedDim: number,
): Float32Array | undefined {
	if (!raw || raw.length === 0) return undefined;
	if (expectedDim > 0 && raw.length !== expectedDim) return undefined;
	const out = raw instanceof Float32Array ? raw : new Float32Array(raw.length);
	let sqNorm = 0;
	for (let i = 0; i < raw.length; i += 1) {
		const value = raw[i] ?? Number.NaN;
		if (!Number.isFinite(value)) return undefined;
		if (!(raw instanceof Float32Array)) out[i] = value;
		sqNorm += value * value;
	}
	return sqNorm > 0 ? out : undefined;
}

function sanitizeUnavailableReason(error: unknown, signal?: AbortSignal): string {
	if (signal?.aborted) return "aborted";
	if (error instanceof Error) {
		if (error.name === "AbortError") return "aborted";
		if (error.name === "TimeoutError" || /timeout|timed out/i.test(error.message)) return "timeout";
		const firstLine = error.message.split(/[\r\n]/, 1)[0]?.trim() ?? "";
		const scrubbed = doubleScrubRecall(firstLine, 120).trim();
		return scrubbed || "embedder-error";
	}
	return "embedder-error";
}

function lexicalRankRows(query: string, unique: readonly RecallCandidateItem[]) {
	const scores = bm25Scores(
		query,
		unique.map((item) => [item.title, item.summary].filter(Boolean).join(" ")),
	);
	return unique.map((item, index) => ({
		item,
		bm25: scores[index] ?? 0,
		coverage: lexicalCoverage(query, [item.title, item.summary].filter(Boolean).join(" ")),
		index,
	}));
}

function lexicalTop(
	rows: ReturnType<typeof lexicalRankRows>,
	limit: number,
	reason?: string,
): RecallCoarseRankResult {
	const ranked = [...rows]
		.sort((a, b) => b.bm25 - a.bm25 || b.coverage - a.coverage || a.index - b.index)
		.slice(0, limit)
		.map((row) => row.item);
	return {
		candidates: ranked,
		diagnostics: {
			mode: "lexical",
			degradedToLexical: Boolean(reason),
			...(reason ? { embeddingUnavailableReason: reason } : {}),
			vectorScoredCount: 0,
		},
	};
}

function fuseLexicalAndVectorRrf(
	rows: ReturnType<typeof lexicalRankRows>,
	vectorScores: ReadonlyMap<number, number>,
	limit: number,
	rrfK: number,
): RecallCandidateItem[] {
	const k = Number.isFinite(rrfK) && rrfK >= 1 ? rrfK : DEFAULT_RECALL_RRF_K;
	const lexicalOrder = [...rows]
		.filter((row) => row.bm25 > 0 || row.coverage > 0)
		.sort((a, b) => b.bm25 - a.bm25 || b.coverage - a.coverage || a.index - b.index);
	const vectorOrder = [...rows]
		.filter((row) => (vectorScores.get(row.index) ?? 0) > 0)
		.sort((a, b) => (vectorScores.get(b.index) ?? 0) - (vectorScores.get(a.index) ?? 0) || a.index - b.index);
	const rrf = new Map<number, number>();
	for (let rank = 0; rank < lexicalOrder.length; rank += 1) {
		const idx = lexicalOrder[rank]?.index;
		if (idx !== undefined) rrf.set(idx, (rrf.get(idx) ?? 0) + 1 / (k + rank + 1));
	}
	for (let rank = 0; rank < vectorOrder.length; rank += 1) {
		const idx = vectorOrder[rank]?.index;
		if (idx !== undefined) rrf.set(idx, (rrf.get(idx) ?? 0) + 1 / (k + rank + 1));
	}
	return [...rows]
		.sort((a, b) => {
			const diff = (rrf.get(b.index) ?? 0) - (rrf.get(a.index) ?? 0);
			if (diff !== 0) return diff;
			const vecDiff = (vectorScores.get(b.index) ?? 0) - (vectorScores.get(a.index) ?? 0);
			return vecDiff !== 0 ? vecDiff : b.bm25 - a.bm25 || a.index - b.index;
		})
		.slice(0, limit)
		.map((row) => {
			const vectorScore = vectorScores.get(row.index);
			return vectorScore !== undefined ? { ...row.item, vectorScore } : row.item;
		});
}

function scoreEmbeddedVectors(
	unique: readonly RecallCandidateItem[],
	qVectors: unknown,
	pVectors: unknown,
	expectedDim: number,
): { readonly scores?: Map<number, number>; readonly reason?: string } {
	if (!Array.isArray(qVectors) || !Array.isArray(pVectors)) return { reason: "invalid-query-vector" };
	const queryVec = toFiniteFloat32(qVectors[0] as readonly number[] | Float32Array | undefined, expectedDim);
	if (!queryVec) return { reason: "invalid-query-vector" };
	const vectorScores = new Map<number, number>();
	for (let i = 0; i < unique.length; i += 1) {
		const vec = toFiniteFloat32(pVectors[i] as readonly number[] | Float32Array | undefined, expectedDim);
		if (!vec) continue;
		const cos = cosineSimilarity(queryVec, vec);
		if (Number.isFinite(cos)) vectorScores.set(i, cos);
	}
	return vectorScores.size > 0 ? { scores: vectorScores } : { reason: "invalid-candidate-vectors" };
}

type EmbedPairResult = {
	readonly qRes?: { readonly vectors?: unknown };
	readonly pRes?: { readonly vectors?: unknown };
};

async function runEmbedPairWithBudget(
	embedder: RecallVectorEmbedder,
	query: string,
	passages: readonly string[],
	timeoutMs: number | undefined,
	callerSignal: AbortSignal | undefined,
): Promise<{ readonly value?: EmbedPairResult; readonly error?: unknown; readonly timedOut?: boolean }> {
	const ac = new AbortController();
	const onCallerAbort = () => ac.abort(callerSignal?.reason);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		if (callerSignal) {
			if (callerSignal.aborted) ac.abort(callerSignal.reason);
			else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
		}
		const budgetPromise = new Promise<{ readonly timedOut: true }>((resolve) => {
			if (timeoutMs !== undefined) {
				timer = setTimeout(() => {
					ac.abort(new Error(`Recall embedding timed out after ${timeoutMs}ms`));
					resolve({ timedOut: true });
				}, timeoutMs);
				timer.unref?.();
			}
			if (callerSignal)
				ac.signal.addEventListener("abort", () => resolve({ timedOut: true }), { once: true });
		});
		const pairPromise = Promise.all([
			Promise.resolve().then(() =>
				embedder.embedTexts([query], { role: "query", signal: ac.signal, timeoutMs }),
			),
			Promise.resolve().then(() =>
				embedder.embedTexts(passages, { role: "passage", signal: ac.signal, timeoutMs }),
			),
		]).then(
			([qRes, pRes]) => ({ value: { qRes, pRes } }),
			(error: unknown) => ({ error }),
		);
		const outcome =
			timeoutMs !== undefined || callerSignal
				? await Promise.race([pairPromise, budgetPromise])
				: await pairPromise;
		if ("timedOut" in outcome) {
			void pairPromise.catch(() => undefined);
			return { timedOut: true };
		}
		return outcome;
	} catch (error) {
		return { error };
	} finally {
		if (timer) clearTimeout(timer);
		if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
	}
}

/**
 * Hybrid coarse recall ranking combining BM25 lexical scores with 384-dim local embeddings
 * via Reciprocal Rank Fusion (`k=60`).
 * - PM-417: empty candidate sets and exhausted budgets short-circuit with 0 embedding calls;
 *   timeouts abort in-flight embedding requests via linked `AbortSignal`.
 * - PM-474: unavailable, timed-out, aborted, or failing embedders degrade cleanly to pure BM25.
 */
export async function rankCoarseCandidatesHybrid(
	query: string,
	candidates: readonly RecallCandidateItem[],
	options: HybridCoarseRankOptions = {},
): Promise<RecallCoarseRankResult> {
	const rawLimit = options.limit ?? 12;
	const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(12, Math.floor(rawLimit))) : 12;
	if (candidates.length === 0) {
		return {
			candidates: [],
			diagnostics: { mode: "lexical", degradedToLexical: false, vectorScoredCount: 0 },
		};
	}
	const seenIds = new Set<string>();
	const unique = candidates.filter((item) => (seenIds.has(item.id) ? false : Boolean(seenIds.add(item.id))));
	const rows = lexicalRankRows(query, unique);
	if (options.signal?.aborted) return lexicalTop(rows, limit, "aborted");
	const precomputed = new Map<number, number>();
	const missingIdx: number[] = [];
	for (let i = 0; i < unique.length; i += 1) {
		const score = unique[i]?.vectorScore;
		if (typeof score === "number" && Number.isFinite(score)) precomputed.set(i, score);
		else missingIdx.push(i);
	}
	if (missingIdx.length === 0) {
		return {
			candidates: fuseLexicalAndVectorRrf(rows, precomputed, limit, options.rrfK ?? DEFAULT_RECALL_RRF_K),
			diagnostics: { mode: "hybrid", degradedToLexical: false, vectorScoredCount: precomputed.size },
		};
	}
	const embedder = options.embedder;
	if (!embedder) {
		if (precomputed.size > 0) {
			return {
				candidates: fuseLexicalAndVectorRrf(rows, precomputed, limit, options.rrfK ?? DEFAULT_RECALL_RRF_K),
				diagnostics: { mode: "hybrid", degradedToLexical: false, vectorScoredCount: precomputed.size },
			};
		}
		return lexicalTop(rows, limit, "embedder-unavailable");
	}
	if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
		return lexicalTop(rows, limit, "timeout");
	}
	const expectedDim = embedder.dimension ?? RECALL_VECTOR_EMBED_DIM;
	const missingItems = missingIdx.map((idx) => unique[idx] as RecallCandidateItem);
	const passages = missingItems.map((item) => [item.title, item.summary].filter(Boolean).join(" "));
	const outcome = await runEmbedPairWithBudget(embedder, query, passages, options.timeoutMs, options.signal);
	if ("error" in outcome && outcome.error !== undefined) {
		return lexicalTop(rows, limit, sanitizeUnavailableReason(outcome.error, options.signal));
	}
	if (!outcome.value) return lexicalTop(rows, limit, options.signal?.aborted ? "aborted" : "timeout");
	const scored = scoreEmbeddedVectors(
		missingItems,
		outcome.value.qRes?.vectors,
		outcome.value.pRes?.vectors,
		expectedDim,
	);
	const merged = new Map(precomputed);
	if (scored.scores) {
		for (const [j, score] of scored.scores) {
			const origIdx = missingIdx[j];
			if (origIdx !== undefined) merged.set(origIdx, score);
		}
	}
	if (merged.size === 0) return lexicalTop(rows, limit, scored.reason ?? "invalid-candidate-vectors");
	return {
		candidates: fuseLexicalAndVectorRrf(rows, merged, limit, options.rrfK ?? DEFAULT_RECALL_RRF_K),
		diagnostics: { mode: "hybrid", degradedToLexical: false, vectorScoredCount: merged.size },
	};
}

/** Convenience helper for `collectCoarseCandidates`: resolves host embedder only when candidates are non-empty. */
export async function rankCollectedCandidates(
	pi: Pick<ExtensionAPI, "events">,
	query: string,
	candidates: readonly RecallCandidateItem[],
	options: Omit<HybridCoarseRankOptions, "embedder"> & { readonly embedder?: RecallVectorEmbedder } = {},
): Promise<RecallCoarseRankResult> {
	const embedder = candidates.length > 0 ? (options.embedder ?? resolveRecallVectorEmbedder(pi)) : undefined;
	return rankCoarseCandidatesHybrid(query, candidates, { ...options, embedder });
}

/** Adapts a `RecallVectorEmbedder` (e.g. host 384-dim local embedder) into a `SkillVectorScorer`. */
export function createSkillVectorScorerFromEmbedder(embedder: RecallVectorEmbedder): SkillVectorScorer {
	const expectedDim = embedder.dimension ?? RECALL_VECTOR_EMBED_DIM;
	const embedOne = async (text: string, role: "query" | "passage"): Promise<Float32Array | undefined> => {
		const trimmed = text.trim();
		if (!trimmed) return undefined;
		const res = await embedder.embedTexts([trimmed], { role });
		return toFiniteFloat32(res?.vectors?.[0], expectedDim);
	};
	return {
		dimension: expectedDim,
		embedQuery: (query) => embedOne(query, "query"),
		embedSkill: (skill) =>
			embedOne([skill.name, skill.description, skill.brief].filter(Boolean).join(" "), "passage"),
	};
}
