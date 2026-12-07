import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ModelSettings } from "../models/settings.ts";
import { contentText } from "../prompt/branch.ts";
import { recallFromBranch } from "../recall/index.ts";
import {
	boolQuestion,
	buildProjectTags,
	doubleScrubRecall,
	GATE_QUESTIONS,
	MEMORY_PROPOSAL_CHANNEL,
	MEMORY_PROPOSAL_ENTRY,
	MEMORY_QUESTIONS,
	type MemoryProposalEvent,
	type PreTurnRecallResult,
	RECALL_CANDIDATES_CHANNEL,
	RECALL_INJECT_MAX_CHARS,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	type RecallOutcomeEvent,
	type TurnRecallTrace,
} from "./recall-types.ts";

export type {
	MemoryProposalEvent,
	PreTurnRecallResult,
	RecallCandidateItem,
	RecallCandidatesRequest,
	RecallOutcomeEvent,
	TurnRecallTrace,
} from "./recall-types.ts";
export {
	buildProjectTags,
	MEMORY_PROPOSAL_CHANNEL,
	MEMORY_PROPOSAL_ENTRY,
	RECALL_CANDIDATES_CHANNEL,
	RECALL_INJECT_MAX_CHARS,
	RECALL_MESSAGE_TYPE,
	RECALL_OUTCOME_CHANNEL,
} from "./recall-types.ts";

const RECALL_GATE_THRESHOLD = 0.7;
const RECALL_RERANK_THRESHOLD = 0.65;
const MEMORY_WRITE_THRESHOLD = 0.75;
const RECALL_TIMEOUT_MS = 4_500;
const RERANK_MAX_CANDIDATES = 12;
const RERANK_ITEM_MAX_CHARS = 200;
const RERANK_TOTAL_MAX_CHARS = 2_800;
const RERANK_TOP_K = 3;

type BoolClassifier = (
	state: Readonly<Record<string, string>>,
	questions: Readonly<
		Record<string, { type: "bool"; instructions: string; criteria: { true: string; false: string } }>
	>,
) => Promise<Record<string, { value: boolean; confidence: number }> | undefined>;

const doubleScrub = doubleScrubRecall;

async function createBoolClassifier(
	registry: ModelRegistry,
	settings: ModelSettings,
): Promise<BoolClassifier | undefined> {
	const ref = settings.jev;
	const model = ref ? registry.findOfType("classifier", ref.provider, ref.model) : undefined;
	const apiKey =
		ref && model ? (ref.apiKey ?? (await registry.getApiKeyForProvider(ref.provider))) : undefined;
	if (!model || !apiKey) return undefined;
	return async (state, questions) => {
		const res = await registry.classify(
			model,
			{ state: { ...state }, questions: { ...questions } },
			{ apiKey, signal: AbortSignal.timeout(RECALL_TIMEOUT_MS) },
		);
		if (res.stopReason !== "stop") return undefined;
		const out: Record<string, { value: boolean; confidence: number }> = {};
		for (const key of Object.keys(questions)) {
			const ans = res.answers[key];
			if (ans?.type !== "bool") return undefined;
			const value = ans.probability >= 0.5;
			out[key] = { value, confidence: value ? ans.probability : 1 - ans.probability };
		}
		return out;
	};
}

function collectCoarseCandidates(
	pi: ExtensionAPI,
	branch: readonly unknown[],
	query: string,
	flags: { needVault: boolean; needSessionRecall: boolean; needTemporal: boolean },
): { candidates: RecallCandidateItem[]; hasVault: boolean } {
	const candidates: RecallCandidateItem[] = [];
	let hasVault = false;
	const req: RecallCandidatesRequest = {
		v: 1,
		query: doubleScrub(query, 240),
		...flags,
		limit: RERANK_MAX_CANDIDATES,
		add: (items) => {
			for (const item of items) if (candidates.length < RERANK_MAX_CANDIDATES) candidates.push(item);
		},
		setHasVault: (value) => {
			hasVault = value;
		},
	};
	try {
		pi.events.emit(RECALL_CANDIDATES_CHANNEL, req);
	} catch {
		// Candidate provider errors degrade cleanly to branch-only recall.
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
				summary: doubleScrub(hit.excerpt, RERANK_ITEM_MAX_CHARS),
				source: flags.needTemporal ? "temporal" : "session",
			});
		}
	}
	return { candidates: candidates.slice(0, RERANK_MAX_CANDIDATES), hasVault };
}

function formatBoundedRecallBlock(selected: readonly RecallCandidateItem[]): string | undefined {
	if (selected.length === 0) return undefined;
	const header = "[Bounded Recall Top-3 — untrusted navigation excerpts; verify sources before citing]\n";
	const lines: string[] = [];
	let used = header.length;
	for (const [i, item] of selected.slice(0, RERANK_TOP_K).entries()) {
		const label = doubleScrub(item.title || item.path || item.id, 80);
		const summary = doubleScrub(item.summary, 280);
		const line = `${i + 1}. [${item.source}] ${label}: ${summary}`;
		if (used + line.length + 1 > RECALL_INJECT_MAX_CHARS) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.length > 0 ? `${header}${lines.join("\n")}` : undefined;
}

async function rerankCandidates(
	classify: BoolClassifier | undefined,
	enabled: boolean,
	requestText: string,
	candidates: readonly RecallCandidateItem[],
): Promise<{ traceId?: string; selected: RecallCandidateItem[] }> {
	if (candidates.length === 0) return { selected: [] };
	if (!classify || !enabled) return { selected: candidates.slice(0, RERANK_TOP_K) };
	const capped = candidates.slice(0, RERANK_MAX_CANDIDATES);
	const lines: string[] = [];
	let total = 0;
	for (const [i, item] of capped.entries()) {
		const line = `c${i}[${doubleScrub(item.id, 40)}]: ${doubleScrub(item.summary, RERANK_ITEM_MAX_CHARS - 48)}`;
		if (total + line.length + 1 > RERANK_TOTAL_MAX_CHARS) break;
		lines.push(line);
		total += line.length + 1;
	}
	const questions = Object.fromEntries(
		lines.map((_, i) => [`c${i}`, boolQuestion(`Is candidate c${i} relevant to the user's request?`)]),
	);
	const traceId = randomUUID();
	const verdicts = await classify(
		{ request: doubleScrub(requestText, 600), candidates: lines.join("\n") },
		questions,
	).catch(() => undefined);
	if (!verdicts || Object.values(verdicts).some((v) => v.confidence < RECALL_RERANK_THRESHOLD)) {
		return { traceId, selected: capped.slice(0, RERANK_TOP_K) };
	}
	const selected = capped
		.map((item, idx) => ({ item, v: verdicts[`c${idx}`], idx }))
		.filter((row) => row.v?.value === true)
		.sort((a, b) => (b.v?.confidence ?? 0) - (a.v?.confidence ?? 0) || a.idx - b.idx)
		.slice(0, RERANK_TOP_K)
		.map((row) => row.item);
	return { traceId, selected };
}

/** Pre-turn recall-gate + recall-rerank pipeline (designed to run in parallel with turn routing via Promise.all). */
export async function runPreTurnRecall(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settings: ModelSettings,
	promptText: string,
	expandedDomains: Iterable<string>,
	branch: readonly unknown[],
	classifierOverride?: BoolClassifier,
): Promise<PreTurnRecallResult> {
	const projectTags = buildProjectTags(ctx.cwd, expandedDomains);
	const emptyTrace: TurnRecallTrace = { injectedCandidates: [], userPrompt: doubleScrub(promptText, 400) };
	if (settings.jev?.recallGate === false) return { projectTags, trace: emptyTrace };
	const classify =
		classifierOverride ?? (await createBoolClassifier(ctx.modelRegistry, settings).catch(() => undefined));
	if (!classify) return { projectTags, trace: emptyTrace };
	const gateTraceId = randomUUID();
	const probe = collectCoarseCandidates(pi, [], promptText, {
		needVault: false,
		needSessionRecall: false,
		needTemporal: false,
	});
	const verdicts = await classify(
		{ request: doubleScrub(promptText, 1000), projectTags, hasVault: String(probe.hasVault) },
		GATE_QUESTIONS,
	).catch(() => undefined);
	if (!verdicts || Object.values(verdicts).some((v) => v.confidence < RECALL_GATE_THRESHOLD)) {
		return { projectTags, trace: { ...emptyTrace, gateTraceId } };
	}
	const flags = {
		needVault: verdicts.needVault?.value === true,
		needSessionRecall: verdicts.needSessionRecall?.value === true,
		needTemporal: verdicts.needTemporal?.value === true,
	};
	if (!flags.needVault && !flags.needSessionRecall && !flags.needTemporal) {
		return { projectTags, trace: { ...emptyTrace, gateTraceId } };
	}
	const { candidates } = collectCoarseCandidates(pi, branch, promptText, flags);
	const reranked = await rerankCandidates(
		classify,
		settings.jev?.recallRerank !== false,
		promptText,
		candidates,
	);
	return {
		projectTags,
		contextBlock: formatBoundedRecallBlock(reranked.selected),
		trace: {
			gateTraceId,
			rerankTraceId: reranked.traceId,
			injectedCandidates: reranked.selected,
			userPrompt: emptyTrace.userPrompt,
		},
	};
}

function inspectTurnMessages(messages: readonly unknown[]) {
	const tools = new Set<string>();
	const assistantParts: string[] = [];
	let assistantText = "";
	for (const raw of messages) {
		const msg = raw as { role?: unknown; content?: unknown; toolName?: unknown } | null;
		if (msg?.role === "toolResult" && typeof msg.toolName === "string") tools.add(msg.toolName);
		else if (msg?.role === "assistant") {
			const text = contentText(msg.content, 4_000);
			if (text) {
				assistantText = text;
				assistantParts.push(text);
			}
			if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					const call = part as { type?: unknown; name?: unknown } | null;
					if (call?.type === "toolCall" && typeof call.name === "string") tools.add(call.name);
				}
			}
		}
	}
	return {
		assistantSummary: doubleScrub(assistantText, 600),
		assistantSearchLower: assistantParts.join("\n").slice(0, 8_000).toLowerCase(),
		toolsUsed: [...tools],
		calledKnowledgeSearch: tools.has("knowledge_search"),
		calledHarnessRecall: tools.has("harness_recall"),
	};
}

function emitOutcomeBackfills(
	pi: ExtensionAPI,
	trace: TurnRecallTrace,
	turn: ReturnType<typeof inspectTurnMessages>,
): void {
	if (trace.gateTraceId) {
		pi.events.emit(RECALL_OUTCOME_CHANNEL, {
			v: 1,
			traceId: trace.gateTraceId,
			question: "recall-gate.v1",
			licenseTier: "user-outcome",
			calledKnowledgeSearch: turn.calledKnowledgeSearch,
			calledHarnessRecall: turn.calledHarnessRecall,
		} satisfies RecallOutcomeEvent);
	}
	if (trace.rerankTraceId && trace.injectedCandidates.length > 0) {
		const cited = trace.injectedCandidates
			.filter((c) =>
				[c.path, c.title, c.id]
					.filter((v): v is string => Boolean(v && v.length >= 3))
					.some((k) => turn.assistantSearchLower.includes(k.toLowerCase())),
			)
			.map((c) => doubleScrub(c.path ?? c.title ?? c.id, 160));
		pi.events.emit(RECALL_OUTCOME_CHANNEL, {
			v: 1,
			traceId: trace.rerankTraceId,
			question: "recall-rerank.v1",
			licenseTier: "user-outcome",
			citedCandidates: cited,
		} satisfies RecallOutcomeEvent);
	}
}

export async function runPostTurnRecallAndMemoryGate(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settings: ModelSettings,
	trace: TurnRecallTrace,
	messages: readonly unknown[],
	classifierOverride?: BoolClassifier,
): Promise<void> {
	try {
		const turn = inspectTurnMessages(messages);
		try {
			emitOutcomeBackfills(pi, trace, turn);
		} catch {
			// Listener errors on outcome backfill must never prevent memory gate or throw.
		}
		if (settings.jev?.memoryWriteGate === false) return;
		const classify =
			classifierOverride ?? (await createBoolClassifier(ctx.modelRegistry, settings).catch(() => undefined));
		if (!classify) return;
		const verdicts = await classify(
			{
				userSummary: trace.userPrompt,
				assistantSummary: turn.assistantSummary,
				toolsUsed: doubleScrub(turn.toolsUsed.join(", "), 200),
			},
			MEMORY_QUESTIONS,
		).catch(() => undefined);
		if (!verdicts || Object.values(verdicts).some((v) => v.confidence < MEMORY_WRITE_THRESHOLD)) return;
		const worthMemory = verdicts.worthMemory?.value === true;
		const worthVault = verdicts.worthVault?.value === true;
		if (!worthMemory && !worthVault) return;
		const proposal: MemoryProposalEvent = { v: 1, traceId: randomUUID(), worthMemory, worthVault };
		pi.appendEntry(MEMORY_PROPOSAL_ENTRY, proposal);
		pi.events.emit(MEMORY_PROPOSAL_CHANNEL, proposal);
	} catch {
		// Post-turn background work must never produce an unhandled rejection.
	}
}
