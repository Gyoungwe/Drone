import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { recallFromBranch } from "../recall/index.ts";
import { bm25Scores, lexicalCoverage } from "./lexical.ts";
import { buildCandidateSlotMap, emitBoolDecisionCorpus } from "./recall-corpus-bridge.ts";
import { classifyRecallError } from "./recall-errors.ts";
import { buildRerankSummary, packRerankCandidates } from "./recall-telemetry.ts";
import {
	doubleScrubRecall,
	RECALL_CANDIDATES_CHANNEL,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	type RecallDecisionEngine,
	type RecallErrorKind,
	type RecallMemoryStats,
	type RecallRerankSummary,
} from "./recall-types.ts";

export const RERANK_TOP_K = 3;
const RECALL_RERANK_THRESHOLD = 0.65;
const CANDIDATES_TIMEOUT_MS = 1_500;
const RERANK_MAX_CANDIDATES = 12;
const RERANK_ITEM_MAX_CHARS = 200;
const RERANK_TOTAL_MAX_CHARS = 2_800;

export function rankCoarseCandidates(
	query: string,
	candidates: readonly RecallCandidateItem[],
	limit = RERANK_MAX_CANDIDATES,
): RecallCandidateItem[] {
	const unique = candidates.filter(
		(item, index) => candidates.findIndex((candidate) => candidate.id === item.id) === index,
	);
	const scores = bm25Scores(
		query,
		unique.map((item) => item.summary),
	);
	return unique
		.map((item, index) => ({
			item,
			score: scores[index] ?? 0,
			coverage: lexicalCoverage(query, item.summary),
			index,
		}))
		.sort((a, b) => b.score - a.score || b.coverage - a.coverage || a.index - b.index)
		.slice(0, Math.max(1, Math.min(RERANK_MAX_CANDIDATES, limit)))
		.map(({ item }) => item);
}

function normalizedMemoryStats(value: unknown): RecallMemoryStats | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const durableCount = "durableCount" in value ? value.durableCount : undefined;
	const observationCount = "observationCount" in value ? value.observationCount : undefined;
	const knowledgeCount = "knowledgeCount" in value ? value.knowledgeCount : undefined;
	const valid = (count: unknown) =>
		count === undefined || (typeof count === "number" && Number.isSafeInteger(count) && count >= 0);
	if (![durableCount, observationCount, knowledgeCount].some((count) => count !== undefined))
		return undefined;
	if (![durableCount, observationCount, knowledgeCount].every(valid)) return undefined;
	return {
		...(typeof durableCount === "number" ? { durableCount } : {}),
		...(typeof observationCount === "number" ? { observationCount } : {}),
		...(typeof knowledgeCount === "number" ? { knowledgeCount } : {}),
	};
}

async function waitForCandidateProviders(
	pi: ExtensionAPI,
	request: RecallCandidatesRequest,
	pending: readonly Promise<unknown>[],
	timeoutMs: number | undefined,
): Promise<void> {
	try {
		pi.events.emit(RECALL_CANDIDATES_CHANNEL, request);
	} catch {
		// Candidate provider errors degrade cleanly to branch-only recall.
	}
	if (pending.length === 0) return;
	const effectiveTimeout =
		timeoutMs !== undefined ? Math.max(1, Math.min(CANDIDATES_TIMEOUT_MS, timeoutMs)) : CANDIDATES_TIMEOUT_MS;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		Promise.allSettled(pending),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, effectiveTimeout);
		}),
	]);
	if (timer) clearTimeout(timer);
}

export type BoolClassifier = (
	state: Readonly<Record<string, string>>,
	questions: Readonly<
		Record<string, { type: "bool"; instructions: string; criteria: { true: string; false: string } }>
	>,
	timeoutMs?: number,
) => Promise<Record<string, { value: boolean; confidence: number }> | undefined>;

function latestCompactionTimestamp(branch: readonly unknown[]): number | undefined {
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index] as { type?: unknown; timestamp?: unknown } | null;
		if (entry?.type !== "compaction") continue;
		const timestamp =
			typeof entry.timestamp === "number"
				? entry.timestamp
				: typeof entry.timestamp === "string"
					? Date.parse(entry.timestamp)
					: Number.NaN;
		return Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : undefined;
	}
	return undefined;
}

async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs?: number): Promise<T | undefined> {
	if (timeoutMs === undefined) return promise;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), Math.max(1, timeoutMs));
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function collectCoarseCandidates(
	pi: ExtensionAPI,
	branch: readonly unknown[],
	query: string,
	flags: { needVault: boolean; needSessionRecall: boolean; needTemporal: boolean },
	timeoutMs?: number,
	requestContext?: { sessionId?: string; projectTrusted?: boolean; projectTags?: readonly string[] },
	options: { includeLocal?: boolean; includeMemory?: boolean; activeSessionBefore?: number } = {},
): Promise<{ candidates: RecallCandidateItem[]; hasVault: boolean; memoryStats?: RecallMemoryStats }> {
	const candidates: RecallCandidateItem[] = [];
	const pending: Promise<unknown>[] = [];
	let hasVault = false;
	let memoryStats: RecallMemoryStats | undefined;
	const req: RecallCandidatesRequest = {
		v: 1,
		query: doubleScrubRecall(query, 240),
		memoryQuery: doubleScrubRecall(query, 4_000),
		...(requestContext?.sessionId ? { sessionId: requestContext.sessionId } : {}),
		...(requestContext?.projectTrusted !== undefined
			? { projectTrusted: requestContext.projectTrusted }
			: {}),
		...(requestContext?.projectTags ? { projectTags: requestContext.projectTags } : {}),
		...((options.activeSessionBefore ?? latestCompactionTimestamp(branch)) !== undefined
			? { activeSessionBefore: options.activeSessionBefore ?? latestCompactionTimestamp(branch) }
			: {}),
		...(options.includeMemory !== undefined ? { includeMemory: options.includeMemory } : {}),
		...flags,
		limit: RERANK_MAX_CANDIDATES,
		add: (items) => {
			for (const item of items) {
				if (candidates.length >= RERANK_MAX_CANDIDATES * 2) break;
				if (!candidates.some((candidate) => candidate.id === item.id)) candidates.push(item);
			}
		},
		setHasVault: (value) => {
			hasVault = value;
		},
		setMemoryStats: (value) => {
			memoryStats = { ...memoryStats, ...normalizedMemoryStats(value) };
		},
		waitUntil: (promise) => {
			pending.push(Promise.resolve(promise).catch(() => undefined));
		},
	};
	await waitForCandidateProviders(pi, req, pending, timeoutMs);
	if (options.includeLocal !== false) {
		for (const [idx, hit] of recallFromBranch(branch, query, 6).entries()) {
			const id = hit.sourceId || `session-${idx}`;
			if (candidates.some((candidate) => candidate.id === id)) continue;
			candidates.push({
				id,
				path: hit.path,
				summary: doubleScrubRecall(hit.excerpt, RERANK_ITEM_MAX_CHARS),
				source: flags.needTemporal ? "temporal" : "session",
				projectScoped: true,
			});
		}
	}
	return {
		candidates: rankCoarseCandidates(query, candidates),
		hasVault,
		...(memoryStats ? { memoryStats } : {}),
	};
}

function emitRerankCorpus(
	pi: ExtensionAPI,
	params: {
		traceId: string;
		modelLabel: string;
		engine: RecallDecisionEngine;
		latencyMs: number;
		request: string;
		candidates: string;
		verdicts: Awaited<ReturnType<BoolClassifier>>;
		lowConf: boolean;
		errorKind?: RecallErrorKind;
		fallbackValues: Readonly<Record<string, boolean>>;
		candidateSlots: Readonly<Record<string, string>>;
	},
): void {
	emitBoolDecisionCorpus(pi, {
		traceId: params.traceId,
		question: "recall-rerank.v1",
		modelLabel: params.modelLabel,
		engine: params.engine,
		latencyMs: params.latencyMs,
		input: { request: params.request, candidates: params.candidates },
		verdicts: params.verdicts,
		lowConf: params.lowConf,
		errorKind: params.errorKind,
		fallbackValues: params.fallbackValues,
		candidateSlots: params.candidateSlots,
	});
}

function rankRerankCandidates(
	included: readonly RecallCandidateItem[],
	verdicts: Awaited<ReturnType<BoolClassifier>>,
	requestText: string,
): { selected: RecallCandidateItem[]; modelConfidence?: number } {
	const relevant = included
		.map((item, idx) => ({ item, v: verdicts?.[`c${idx}`], idx }))
		.filter((row) => row.v?.value === true && row.v.confidence >= RECALL_RERANK_THRESHOLD)
		.sort((a, b) => (b.v?.confidence ?? 0) - (a.v?.confidence ?? 0) || a.idx - b.idx);
	const selected = relevant
		.filter((row) => {
			if (row.item.projectScoped === true) return true;
			const lexicalText = [row.item.title, row.item.path, row.item.summary].filter(Boolean).join(" ");
			return (
				lexicalCoverage(requestText, lexicalText) >= 0.18 ||
				(bm25Scores(requestText, [lexicalText])[0] ?? 0) >= 0.16
			);
		})
		.slice(0, RERANK_TOP_K);
	return {
		selected: selected.map((row) => row.item),
		modelConfidence: relevant[0]?.v?.confidence,
	};
}

function unrankedResult(
	candidateCount: number,
	reason: string,
): {
	selected: RecallCandidateItem[];
	summary: RecallRerankSummary;
} {
	return {
		selected: [],
		summary: buildRerankSummary({ totalCandidates: candidateCount, keptTitles: [], fallbackReason: reason }),
	};
}

export async function rerankCandidates(
	pi: ExtensionAPI,
	modelLabel: string,
	engine: RecallDecisionEngine,
	classify: BoolClassifier | undefined,
	enabled: boolean,
	requestText: string,
	candidates: readonly RecallCandidateItem[],
	timeoutMs?: number,
): Promise<{
	traceId?: string;
	selected: RecallCandidateItem[];
	candidateSlots?: Record<string, string>;
	summary?: RecallRerankSummary;
}> {
	if (candidates.length === 0) return { selected: [] };
	if (!classify || !enabled) {
		return unrankedResult(candidates.length, !enabled ? "disabled" : "classifier-unavailable");
	}
	const capped = candidates.slice(0, RERANK_MAX_CANDIDATES);
	const { lines, included, questions, candidatesText } = packRerankCandidates(
		capped,
		RERANK_ITEM_MAX_CHARS,
		RERANK_TOTAL_MAX_CHARS,
	);
	const traceId = randomUUID();
	const candidateSlots = buildCandidateSlotMap(included);
	const scrubbedReq = doubleScrubRecall(requestText, 600);
	const startedAt = Date.now();
	const outcome = await raceWithTimeout(
		classify({ request: scrubbedReq, candidates: candidatesText }, questions, timeoutMs).then(
			(value) => ({ value }),
			(error: unknown) => ({ errorKind: classifyRecallError(error) }),
		),
		timeoutMs,
	);
	const verdicts = outcome && "value" in outcome ? outcome.value : undefined;
	const errorKind = !outcome
		? "timeout"
		: "errorKind" in outcome
			? outcome.errorKind
			: verdicts
				? undefined
				: "parse_error";
	const latencyMs = Date.now() - startedAt;
	const lowConf = !verdicts || !Object.values(verdicts).some((v) => v.confidence >= RECALL_RERANK_THRESHOLD);
	emitRerankCorpus(pi, {
		traceId,
		modelLabel,
		engine,
		latencyMs,
		request: scrubbedReq,
		candidates: candidatesText,
		verdicts,
		lowConf,
		errorKind,
		fallbackValues: Object.fromEntries(lines.map((_, i) => [`c${i}`, false])),
		candidateSlots,
	});
	if (!verdicts) {
		const summary = buildRerankSummary({
			totalCandidates: included.length,
			keptTitles: [],
			fallbackReason: errorKind ?? "low-confidence",
			...(errorKind ? { errorKind } : {}),
			latencyMs,
		});
		return { traceId, selected: [], candidateSlots, summary };
	}
	const { selected, modelConfidence } = rankRerankCandidates(included, verdicts, scrubbedReq);
	const summary = buildRerankSummary({
		totalCandidates: included.length,
		keptTitles: selected.map((item) => item.title || item.path || item.id),
		...(modelConfidence !== undefined ? { modelConfidence } : {}),
		...(selected.length === 0 ? { fallbackReason: lowConf ? "low-confidence" : "no-dual-signal" } : {}),
		latencyMs,
	});
	return { traceId, selected, candidateSlots, summary };
}
