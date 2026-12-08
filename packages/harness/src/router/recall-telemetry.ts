import type { ModelSettings } from "../models/settings.ts";
import { contentText } from "../prompt/branch.ts";
import { splitPrompt } from "./hint.ts";
import { isTemporalRecallTool } from "./recall-corpus-bridge.ts";
import {
	boolQuestion,
	doubleScrubRecall,
	type PreTurnRecallResult,
	RECALL_INJECT_MAX_CHARS,
	type RecallCandidateItem,
	type RecallDecisionEngine,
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
	lowConf: boolean,
): RecallGateSummary {
	const confidences = verdicts
		? {
				...(verdicts.needVault ? { needVault: verdicts.needVault.confidence } : {}),
				...(verdicts.needSessionRecall ? { needSessionRecall: verdicts.needSessionRecall.confidence } : {}),
				...(verdicts.needTemporal ? { needTemporal: verdicts.needTemporal.confidence } : {}),
			}
		: undefined;
	if (!verdicts) {
		return { needVault: false, needSessionRecall: false, needTemporal: false, fallbackReason: "error" };
	}
	return {
		needVault: lowConf ? false : verdicts.needVault?.value === true,
		needSessionRecall: lowConf ? false : verdicts.needSessionRecall?.value === true,
		needTemporal: lowConf ? false : verdicts.needTemporal?.value === true,
		...(confidences && Object.keys(confidences).length > 0 ? { confidences } : {}),
		...(lowConf ? { fallbackReason: "low-confidence" } : {}),
	};
}

export function buildRerankSummary(params: {
	readonly totalCandidates: number;
	readonly keptTitles: readonly string[];
	readonly topScore?: number;
	readonly fallbackReason?: string;
}): RecallRerankSummary {
	return {
		totalCandidates: params.totalCandidates,
		keptCount: params.keptTitles.length,
		...(params.topScore !== undefined ? { topScore: params.topScore } : {}),
		...(params.keptTitles.length > 0 ? { titles: params.keptTitles } : {}),
		...(params.fallbackReason ? { fallbackReason: params.fallbackReason } : {}),
	};
}

/** Builds a `drone-context-recall` custom entry payload from pre-turn recall gate/rerank results. */
export function buildContextRecallEntry(
	recall: PreTurnRecallResult | undefined,
): Record<string, unknown> | undefined {
	if (!recall || (!recall.recallGate && !recall.recallRerank)) return undefined;
	const injected = recall.trace.injectedCandidates;
	const vaultItems = injected
		.filter((item) => item.source === "vault")
		.map((item) => ({
			path: doubleScrubRecall(item.path ?? item.id, 240),
			title: doubleScrubRecall(item.title ?? item.path ?? item.id, 160),
		}));
	const memoryItems = injected.filter((item) => item.source !== "vault");
	const memoryTitles = memoryItems
		.map((item) => doubleScrubRecall(item.title ?? item.summary, 160))
		.filter(Boolean);
	return {
		durableCount: 0,
		observationCount: memoryItems.length,
		knowledgeCount: vaultItems.length,
		memoryTitles,
		knowledgeItems: vaultItems,
		...(recall.engine ? { engine: recall.engine } : {}),
		...(recall.recallGate ? { recallGate: recall.recallGate } : {}),
		...(recall.recallRerank ? { recallRerank: recall.recallRerank } : {}),
	};
}

function cleanProposalLine(raw: string): string {
	return raw
		.replaceAll(/```[\s\S]*?```/g, " ")
		.replaceAll(/^#{1,6}\s+/gm, "")
		.replaceAll(/\s+/g, " ")
		.trim();
}

/** Extracts a clean, secret-scrubbed title and content preview for a memory-write-gate proposal. */
export function extractMemoryProposalDraft(
	userPrompt: string,
	assistantSummary: string,
): { readonly suggestedTitle?: string; readonly suggestedContent?: string } {
	const userClean = doubleScrubRecall(cleanProposalLine(userPrompt), 320);
	const assistantClean = doubleScrubRecall(cleanProposalLine(assistantSummary), 420);
	const primary = userClean || assistantClean;
	if (!primary) return {};
	const firstSentence = primary.match(/^(.+?[。！？.!?\n])(?:\s|$)/)?.[1] ?? primary;
	const suggestedTitle =
		firstSentence.length > 80 ? `${firstSentence.slice(0, 79).trimEnd()}…` : firstSentence.trim();
	const combined =
		userClean && assistantClean && assistantClean !== userClean
			? `${userClean}\n\n${assistantClean}`
			: primary;
	const suggestedContent = combined.length > 600 ? `${combined.slice(0, 599).trimEnd()}…` : combined.trim();
	return {
		...(suggestedTitle ? { suggestedTitle } : {}),
		...(suggestedContent ? { suggestedContent } : {}),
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
