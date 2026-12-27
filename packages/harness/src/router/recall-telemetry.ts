import { cleanRecallTitles, isNoisyRecallText } from "@gyoungwe/drone-contracts";
import type { ModelSettings } from "../models/settings.ts";
import { contentText } from "../prompt/branch.ts";
import { splitPrompt } from "./hint.ts";
import { bm25Scores, lexicalCoverage } from "./lexical.ts";
import { isTemporalRecallTool } from "./recall-corpus-bridge.ts";
import {
	boolQuestion,
	doubleScrubRecall,
	type PreTurnRecallResult,
	RECALL_INJECT_MAX_CHARS,
	type RecallCandidateItem,
	type RecallDecisionEngine,
	type RecallErrorKind,
	type RecallGateSummary,
	type RecallRerankSummary,
} from "./recall-types.ts";

/** Custom entry type consumed by host `harness-entry-bridge` and renderer `ProcessBlock`. */
export const CONTEXT_RECALL_ENTRY_TYPE = "drone-context-recall";

export function resolveDecisionEngine(settings: ModelSettings): RecallDecisionEngine {
	return settings.jev?.provider === "laya-local" ? "laya-local" : "hosted-jev";
}

export function buildGateSummary(
	verdicts: Readonly<Record<string, { value: boolean; confidence: number }>> | undefined,
	decisions: {
		needVault: boolean;
		needSessionRecall: boolean;
		needTemporal: boolean;
		uncertain: readonly string[];
	},
	errorKind?: RecallErrorKind,
	latencyMs?: number,
): RecallGateSummary {
	const confidences = verdicts
		? {
				...(verdicts.needVault ? { needVault: verdicts.needVault.confidence } : {}),
				...(verdicts.needSessionRecall ? { needSessionRecall: verdicts.needSessionRecall.confidence } : {}),
				...(verdicts.needTemporal ? { needTemporal: verdicts.needTemporal.confidence } : {}),
			}
		: undefined;
	return {
		needVault: decisions.needVault,
		needSessionRecall: decisions.needSessionRecall,
		needTemporal: decisions.needTemporal,
		...(confidences && Object.keys(confidences).length > 0 ? { confidences } : {}),
		...(decisions.uncertain.length > 0 ? { fallbackReason: decisions.uncertain.join(",") } : {}),
		...(errorKind ? { errorKind } : {}),
		...(latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(latencyMs)) } : {}),
	};
}

export function buildRerankSummary(params: {
	readonly totalCandidates: number;
	readonly keptTitles: readonly string[];
	readonly modelConfidence?: number;
	readonly fallbackReason?: string;
	readonly errorKind?: RecallErrorKind;
	readonly latencyMs?: number;
	readonly degradedToLexical?: boolean;
	readonly embeddingUnavailableReason?: string;
}): RecallRerankSummary {
	return {
		totalCandidates: params.totalCandidates,
		keptCount: params.keptTitles.length,
		...(params.modelConfidence !== undefined ? { modelConfidence: params.modelConfidence } : {}),
		...(params.keptTitles.length > 0 ? { titles: params.keptTitles } : {}),
		...(params.fallbackReason ? { fallbackReason: params.fallbackReason } : {}),
		...(params.errorKind ? { errorKind: params.errorKind } : {}),
		...(params.latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(params.latencyMs)) } : {}),
		...(params.degradedToLexical !== undefined ? { degradedToLexical: params.degradedToLexical } : {}),
		...(params.embeddingUnavailableReason
			? { embeddingUnavailableReason: params.embeddingUnavailableReason }
			: {}),
	};
}

/** Builds a `drone-context-recall` custom entry payload from pre-turn recall gate/rerank results. */
export function buildContextRecallEntry(
	recall: PreTurnRecallResult | undefined,
): Record<string, unknown> | undefined {
	if (!recall || (!recall.recallGate && !recall.recallRerank)) return undefined;
	const injected = recall.trace.injectedCandidates;
	const vaultItems: Array<{ path: string; title: string }> = [];
	const seenVaultPaths = new Set<string>();
	for (const item of injected) {
		if (item.source !== "vault") continue;
		const path = doubleScrubRecall(item.path ?? item.id, 240);
		if (!path || seenVaultPaths.has(path)) continue;
		seenVaultPaths.add(path);
		vaultItems.push({
			path,
			title: doubleScrubRecall(item.title ?? item.path ?? item.id, 160),
		});
	}
	const curatedTitles: string[] = [];
	const rawBranchExcerpts: string[] = [];
	for (const item of injected) {
		if (item.source !== "memory" && item.source !== "session" && item.source !== "temporal") continue;
		if (item.title?.trim()) {
			if (!isNoisyRecallText(item.title)) curatedTitles.push(doubleScrubRecall(item.title, 160));
		} else if (item.summary.trim() && !isNoisyRecallText(item.summary)) {
			rawBranchExcerpts.push(doubleScrubRecall(item.summary, 160));
		}
	}
	const memoryTitles = cleanRecallTitles(curatedTitles);
	const sessionExcerpts = cleanRecallTitles(rawBranchExcerpts);
	const knowledgeCount = recall.knowledgeCount ?? (vaultItems.length || undefined);
	return {
		...(knowledgeCount !== undefined ? { knowledgeCount } : {}),
		memoryTitles,
		...(sessionExcerpts.length > 0 ? { sessionExcerpts } : {}),
		knowledgeItems: vaultItems,
		...(recall.engine ? { engine: recall.engine } : {}),
		...(recall.recallGate ? { recallGate: recall.recallGate } : {}),
		...(recall.recallRerank ? { recallRerank: recall.recallRerank } : {}),
		...(recall.degradedToLexical !== undefined ? { degradedToLexical: recall.degradedToLexical } : {}),
		...(recall.embeddingUnavailableReason
			? { embeddingUnavailableReason: recall.embeddingUnavailableReason }
			: {}),
	};
}

export function formatBoundedRecallBlock(
	selected: readonly RecallCandidateItem[],
	topK: number,
): string | undefined {
	if (selected.length === 0) return undefined;
	const header = "[Bounded Recall Top-3 — untrusted navigation excerpts; verify sources before citing]\n";
	const lines: string[] = [];
	let used = header.length;
	for (const [i, item] of selected.slice(0, topK).entries()) {
		const label = doubleScrubRecall(item.title || item.path || item.id, 80);
		const summary = doubleScrubRecall(item.summary, 280);
		const line = `${i + 1}. [${item.source}] ${label}: ${summary}`;
		if (used + line.length + 1 > RECALL_INJECT_MAX_CHARS) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.length > 0 ? `${header}${lines.join("\n")}` : undefined;
}

export function inspectTurnMessages(messages: readonly unknown[]) {
	const tools = new Set<string>();
	const assistantParts: string[] = [];
	let assistantText = "";
	let calledTemporalRecall = false;
	for (const raw of messages) {
		const msg = raw as { role?: unknown; content?: unknown; toolName?: unknown; details?: unknown } | null;
		if (msg?.role === "toolResult" && typeof msg.toolName === "string") {
			tools.add(msg.toolName);
			if (isTemporalRecallTool(msg.toolName, msg.details)) calledTemporalRecall = true;
		} else if (msg?.role === "assistant") {
			const text = contentText(msg.content, 4_000);
			if (text) {
				assistantText = text;
				assistantParts.push(text);
			}
			if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					const call = part as {
						type?: unknown;
						name?: unknown;
						arguments?: unknown;
						input?: unknown;
					} | null;
					if (call?.type === "toolCall" && typeof call.name === "string") {
						tools.add(call.name);
						if (isTemporalRecallTool(call.name, call.arguments ?? call.input)) calledTemporalRecall = true;
					}
				}
			}
		}
	}
	return {
		assistantSummary: doubleScrubRecall(assistantText, 600),
		assistantSearchLower: assistantParts.join("\n").slice(0, 8_000).toLowerCase(),
		toolsUsed: [...tools],
		calledKnowledgeSearch: tools.has("knowledge_search"),
		calledHarnessRecall: tools.has("harness_recall"),
		calledTemporalRecall,
	};
}

/** Extracts only the latest prior user utterance text from the session branch (no assistant/tool/file text). */
export function previousUserIntent(branch: readonly unknown[]): string | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as { type?: unknown; message?: { role?: unknown; content?: unknown } } | null;
		if (entry?.type !== "message" || entry.message?.role !== "user") continue;
		const content = entry.message.content;
		const raw =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.flatMap((block) => {
								const part = block as { type?: unknown; text?: unknown } | null;
								return part?.type === "text" && typeof part.text === "string" ? [part.text] : [];
							})
							.join("\n")
					: "";
		const text = splitPrompt(raw).text.trim();
		if (text) return text;
	}
	return undefined;
}

export const RECALL_PASSTHROUGH_VECTOR_THRESHOLD = 0.32;
const RECALL_PASSTHROUGH_LEXICAL_COVERAGE = 0.35;
const RECALL_PASSTHROUGH_BM25_THRESHOLD = 0.45;

/** Deterministic high-confidence passthrough when fast-brain classifier is unavailable. */
export function selectClassifierUnavailablePassthrough(
	requestText: string,
	candidates: readonly RecallCandidateItem[],
	options: {
		readonly degradedToLexical?: boolean;
		readonly maxSelected?: number;
		readonly capPerSource?: number;
	} = {},
): RecallCandidateItem[] {
	const maxSelected = Math.max(0, options.maxSelected ?? 3);
	const capPerSource = Math.max(1, options.capPerSource ?? 2);
	if (maxSelected === 0 || candidates.length === 0) return [];
	const rows = candidates
		.map((item, idx) => {
			if (item.matchedScope === "other-project") return null;
			if (item.scope === "project" && item.projectScoped !== true) return null;
			const hasSemantic = !options.degradedToLexical && typeof item.vectorScore === "number";
			const vec = hasSemantic ? (item.vectorScore as number) : -1;
			if (hasSemantic) {
				return vec >= RECALL_PASSTHROUGH_VECTOR_THRESHOLD ? { item, score: vec, idx } : null;
			}
			// Never echo in-branch session/temporal history back as a new route hint under lexical fallback.
			if (item.source !== "memory" && item.source !== "vault") return null;
			const text = [item.title, item.path, item.summary].filter(Boolean).join(" ");
			const cov = lexicalCoverage(requestText, text);
			const bm25 = Math.max(item.lexicalScore ?? 0, bm25Scores(requestText, [text])[0] ?? 0);
			const ok = cov >= RECALL_PASSTHROUGH_LEXICAL_COVERAGE || bm25 >= RECALL_PASSTHROUGH_BM25_THRESHOLD;
			return ok ? { item, score: bm25 + cov, idx } : null;
		})
		.filter((row): row is { item: RecallCandidateItem; score: number; idx: number } => row !== null)
		.sort((a, b) => b.score - a.score || a.idx - b.idx);
	const selected: RecallCandidateItem[] = [];
	const perSource = new Map<string, number>();
	for (const row of rows) {
		if (selected.length >= maxSelected) break;
		const used = perSource.get(row.item.source) ?? 0;
		if (used >= capPerSource) continue;
		perSource.set(row.item.source, used + 1);
		selected.push(row.item);
	}
	return selected;
}

export function buildPassthroughRerankResult(
	requestText: string,
	candidates: readonly RecallCandidateItem[],
	options?: {
		readonly degradedToLexical?: boolean;
		readonly maxSelected?: number;
		readonly capPerSource?: number;
	},
) {
	const selected = selectClassifierUnavailablePassthrough(requestText, candidates, options);
	return {
		selected,
		summary: buildRerankSummary({
			totalCandidates: candidates.length,
			keptTitles: selected.map((item) => item.title || item.path || item.id),
			fallbackReason: selected.length > 0 ? "classifier-unavailable-passthrough" : "classifier-unavailable",
		}),
	};
}

export function packRerankCandidates(
	capped: readonly RecallCandidateItem[],
	itemMaxChars: number,
	totalMaxChars: number,
) {
	const lines: string[] = [];
	const included: RecallCandidateItem[] = [];
	let total = 0;
	for (const [i, item] of capped.entries()) {
		const line = `c${i}[${doubleScrubRecall(item.id, 40)}]: ${doubleScrubRecall(item.summary, itemMaxChars - 48)}`;
		if (total + line.length + 1 > totalMaxChars) break;
		lines.push(line);
		included.push(item);
		total += line.length + 1;
	}
	const questions = Object.fromEntries(
		lines.map((_, i) => [`c${i}`, boolQuestion(`Is candidate c${i} relevant to the user's request?`)]),
	);
	return { lines, included, questions, candidatesText: lines.join("\n") };
}
