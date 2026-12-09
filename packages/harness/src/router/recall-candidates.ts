import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { recallFromBranch } from "../recall/index.ts";
import { buildCandidateSlotMap, emitBoolDecisionCorpus } from "./recall-corpus-bridge.ts";
import { buildRerankSummary, packRerankCandidates } from "./recall-telemetry.ts";
import {
	doubleScrubRecall,
	RECALL_CANDIDATES_CHANNEL,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	type RecallDecisionEngine,
	type RecallRerankSummary,
} from "./recall-types.ts";

export const RERANK_TOP_K = 3;
const RECALL_RERANK_THRESHOLD = 0.65;
const CANDIDATES_TIMEOUT_MS = 1_500;
const RERANK_MAX_CANDIDATES = 12;
const RERANK_ITEM_MAX_CHARS = 200;
const RERANK_TOTAL_MAX_CHARS = 2_800;

export type BoolClassifier = (
	state: Readonly<Record<string, string>>,
	questions: Readonly<
		Record<string, { type: "bool"; instructions: string; criteria: { true: string; false: string } }>
	>,
	timeoutMs?: number,
) => Promise<Record<string, { value: boolean; confidence: number }> | undefined>;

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
): Promise<{ candidates: RecallCandidateItem[]; hasVault: boolean }> {
	const candidates: RecallCandidateItem[] = [];
	const pending: Promise<unknown>[] = [];
	let hasVault = false;
	const req: RecallCandidatesRequest = {
		v: 1,
		query: doubleScrubRecall(query, 240),
		...flags,
		limit: RERANK_MAX_CANDIDATES,
		add: (items) => {
			for (const item of items) if (candidates.length < RERANK_MAX_CANDIDATES) candidates.push(item);
		},
		setHasVault: (value) => {
			hasVault = value;
		},
		waitUntil: (promise) => {
			pending.push(Promise.resolve(promise).catch(() => undefined));
		},
	};
	try {
		pi.events.emit(RECALL_CANDIDATES_CHANNEL, req);
	} catch {
		// Candidate provider errors degrade cleanly to branch-only recall.
	}
	if (pending.length > 0) {
		const effectiveTimeout =
			timeoutMs !== undefined
				? Math.max(1, Math.min(CANDIDATES_TIMEOUT_MS, timeoutMs))
				: CANDIDATES_TIMEOUT_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.allSettled(pending),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, effectiveTimeout);
			}),
		]);
		if (timer) clearTimeout(timer);
	}
	if ((flags.needSessionRecall || flags.needTemporal) && candidates.length < RERANK_MAX_CANDIDATES) {
		for (const [idx, hit] of recallFromBranch(
			branch,
			query,
			Math.min(6, RERANK_MAX_CANDIDATES - candidates.length),
		).entries()) {
			candidates.push({
				id: hit.sourceId || `session-${idx}`,
				path: hit.path,
				summary: doubleScrubRecall(hit.excerpt, RERANK_ITEM_MAX_CHARS),
				source: flags.needTemporal ? "temporal" : "session",
			});
		}
	}
	return { candidates: candidates.slice(0, RERANK_MAX_CANDIDATES), hasVault };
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
	if (!classify || !enabled) return { selected: candidates.slice(0, RERANK_TOP_K) };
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
	const verdicts = await raceWithTimeout(
		classify({ request: scrubbedReq, candidates: candidatesText }, questions, timeoutMs).catch(
			() => undefined,
		),
		timeoutMs,
	);
	const latencyMs = Date.now() - startedAt;
	const lowConf = !verdicts || Object.values(verdicts).some((v) => v.confidence < RECALL_RERANK_THRESHOLD);
	if (verdicts) {
		emitBoolDecisionCorpus(pi, {
			traceId,
			question: "recall-rerank.v1",
			modelLabel,
			engine,
			latencyMs,
			input: { request: scrubbedReq, candidates: candidatesText },
			verdicts,
			lowConf,
			fallbackValues: Object.fromEntries(lines.map((_, i) => [`c${i}`, false])),
			candidateSlots,
		});
	}
	if (lowConf) {
		const fallbackSelected = capped.slice(0, RERANK_TOP_K);
		const summary = buildRerankSummary({
			totalCandidates: included.length,
			keptTitles: fallbackSelected.map((item) => item.title || item.path || item.id),
			fallbackReason: verdicts ? "low-confidence" : "error",
		});
		return { traceId, selected: fallbackSelected, candidateSlots, summary };
	}
	const ranked = included
		.map((item, idx) => ({ item, v: verdicts[`c${idx}`], idx }))
		.filter((row) => row.v?.value === true)
		.sort((a, b) => (b.v?.confidence ?? 0) - (a.v?.confidence ?? 0) || a.idx - b.idx)
		.slice(0, RERANK_TOP_K);
	const selected = ranked.map((row) => row.item);
	const summary = buildRerankSummary({
		totalCandidates: included.length,
		keptTitles: selected.map((item) => item.title || item.path || item.id),
		topScore: ranked[0]?.v?.confidence,
	});
	return { traceId, selected, candidateSlots, summary };
}
