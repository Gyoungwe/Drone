import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, posix as posixPath, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeMemoryText } from "@gyoungwe/drone-contracts";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { recallFromBranch } from "../recall/index.ts";
import { bm25Scores, lexicalCoverage } from "./lexical.ts";
import { buildCandidateSlotMap, emitBoolDecisionCorpus } from "./recall-corpus-bridge.ts";
import { classifyRecallError } from "./recall-errors.ts";
import { buildRerankSummary, packRerankCandidates } from "./recall-telemetry.ts";
import {
	doubleScrubRecall,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	type RecallDecisionEngine,
	type RecallErrorKind,
	type RecallRerankSummary,
	VAULT_CANDIDATES_CHANNEL,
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

async function waitForCandidateProviders(
	pi: ExtensionAPI,
	request: RecallCandidatesRequest,
	pending: readonly Promise<unknown>[],
	timeoutMs: number | undefined,
): Promise<void> {
	try {
		pi.events.emit(VAULT_CANDIDATES_CHANNEL, request);
	} catch {
		// Candidate provider errors degrade cleanly to branch-only recall.
	}
	if (pending.length === 0) return;
	if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) return;
	const effectiveTimeout =
		timeoutMs !== undefined ? Math.min(CANDIDATES_TIMEOUT_MS, timeoutMs) : CANDIDATES_TIMEOUT_MS;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		Promise.allSettled(pending),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, effectiveTimeout);
			timer.unref?.();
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

async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs?: number): Promise<T | undefined> {
	if (timeoutMs === undefined) return promise;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		void promise.catch(() => undefined);
		return undefined;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function resolveExistingPrefix(absPath: string): string {
	const trailing: string[] = [];
	let current = absPath;
	while (!lstatSync(current, { throwIfNoEntry: false })) {
		const parent = dirname(current);
		if (parent === current) return absPath;
		trailing.unshift(current.slice(parent.length).replace(/^[\\/]+/, ""));
		current = parent;
	}
	try {
		const realBase = realpathSync.native(current);
		return trailing.length > 0 ? join(realBase, ...trailing) : realBase;
	} catch {
		return absPath;
	}
}

function normalizeProjectPath(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) return "";
	const slashed = trimmed.replaceAll("\\", "/");
	const winDrive = /^[A-Za-z]:\//.test(slashed);
	if (!winDrive && !slashed.startsWith("/")) return "";
	const base = isAbsolute(trimmed) ? resolveExistingPrefix(resolve(trimmed)) : slashed;
	const norm = posixPath.normalize(base.replaceAll("\\", "/"));
	const stripped = norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm) ? norm.replace(/\/+$/, "") : norm;
	return foldPath(stripped);
}

function isForeignProjectCandidate(item: RecallCandidateItem, currentCwd: string | undefined): boolean {
	if (item.matchedScope === "other-project") return true;
	if (item.scope === "project" && item.projectScoped === false) return true;
	if (item.projectPath !== undefined) {
		if (!currentCwd?.trim()) return true;
		const normalizedCurrent = normalizeProjectPath(currentCwd);
		const normalizedItem = normalizeProjectPath(item.projectPath);
		if (!normalizedCurrent || !normalizedItem || normalizedCurrent !== normalizedItem) return true;
		return false;
	}
	if (item.scope === "project" && item.projectScoped !== true) return true;
	return false;
}

export async function collectCoarseCandidates(
	pi: ExtensionAPI,
	branch: readonly unknown[],
	query: string,
	flags: { needVault: boolean; needSessionRecall: boolean; needTemporal: boolean },
	timeoutMs?: number,
	requestContext?: {
		sessionId?: string;
		cwd?: string;
		projectTrusted?: boolean;
		projectTags?: readonly string[];
	},
	options: { includeLocal?: boolean } = {},
): Promise<{ candidates: RecallCandidateItem[]; hasVault: boolean; knowledgeCount?: number }> {
	const candidates: RecallCandidateItem[] = [];
	const pending: Promise<unknown>[] = [];
	let hasVault = false;
	let knowledgeCount: number | undefined;
	const currentCwd = requestContext?.cwd;
	const req: RecallCandidatesRequest = {
		v: 1,
		query: doubleScrubRecall(query, 240),
		...(requestContext?.sessionId ? { sessionId: requestContext.sessionId } : {}),
		...(currentCwd ? { cwd: currentCwd } : {}),
		...(requestContext?.projectTrusted !== undefined
			? { projectTrusted: requestContext.projectTrusted }
			: {}),
		...(requestContext?.projectTags ? { projectTags: requestContext.projectTags } : {}),
		...flags,
		limit: RERANK_MAX_CANDIDATES,
		add: (items) => {
			for (const item of items) {
				if (item.source !== "vault") continue;
				if (isForeignProjectCandidate(item, currentCwd)) continue;
				if (candidates.length >= RERANK_MAX_CANDIDATES * 2) break;
				if (candidates.some((candidate) => candidate.id === item.id)) continue;
				const cleanSummary = sanitizeMemoryText(item.summary);
				const cleanTitle = item.title ? sanitizeMemoryText(item.title) : "";
				if (!cleanSummary && !cleanTitle) continue;
				candidates.push({
					...item,
					...(item.title !== undefined ? { title: cleanTitle } : {}),
					summary: cleanSummary || cleanTitle,
				});
			}
		},
		setHasVault: (value) => {
			hasVault = value;
		},
		setKnowledgeCount: (value) => {
			if (Number.isSafeInteger(value) && value >= 0) knowledgeCount = value;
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
			const cleanExcerpt = sanitizeMemoryText(hit.excerpt);
			if (!cleanExcerpt) continue;
			candidates.push({
				id,
				path: hit.path,
				summary: doubleScrubRecall(cleanExcerpt, RERANK_ITEM_MAX_CHARS),
				source: flags.needTemporal ? "temporal" : "session",
				projectScoped: true,
			});
		}
	}
	return {
		candidates: rankCoarseCandidates(query, candidates),
		hasVault,
		...(knowledgeCount !== undefined ? { knowledgeCount } : {}),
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
			if (row.item.matchedScope === "other-project") return false;
			if (row.item.scope === "project" && row.item.projectScoped === false) return false;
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
