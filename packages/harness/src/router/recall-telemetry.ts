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
	type RecallErrorKind,
	type RecallGateSummary,
	type RecallMemoryStats,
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
	if (!verdicts) {
		return {
			needVault: false,
			needSessionRecall: false,
			needTemporal: false,
			...(errorKind ? { errorKind, fallbackReason: errorKind } : {}),
			...(latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(latencyMs)) } : {}),
		};
	}
	return {
		needVault: lowConf ? false : verdicts.needVault?.value === true,
		needSessionRecall: lowConf ? false : verdicts.needSessionRecall?.value === true,
		needTemporal: lowConf ? false : verdicts.needTemporal?.value === true,
		...(confidences && Object.keys(confidences).length > 0 ? { confidences } : {}),
		...(lowConf ? { fallbackReason: "low-confidence" } : {}),
		...(latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(latencyMs)) } : {}),
	};
}

export function buildRerankSummary(params: {
	readonly totalCandidates: number;
	readonly keptTitles: readonly string[];
	readonly topScore?: number;
	readonly fallbackReason?: string;
	readonly errorKind?: RecallErrorKind;
	readonly latencyMs?: number;
}): RecallRerankSummary {
	return {
		totalCandidates: params.totalCandidates,
		keptCount: params.keptTitles.length,
		...(params.topScore !== undefined ? { topScore: params.topScore } : {}),
		...(params.keptTitles.length > 0 ? { titles: params.keptTitles } : {}),
		...(params.fallbackReason ? { fallbackReason: params.fallbackReason } : {}),
		...(params.errorKind ? { errorKind: params.errorKind } : {}),
		...(params.latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(params.latencyMs)) } : {}),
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
	const memoryItems = injected.filter(
		(item) => item.source === "memory" || item.source === "session" || item.source === "temporal",
	);
	const memoryTitles = memoryItems
		.map((item) => doubleScrubRecall(item.title ?? item.summary, 160))
		.filter(Boolean);
	const stats: RecallMemoryStats = recall.memoryStats ?? {};
	const observationCount =
		stats.observationCount ??
		(memoryItems.some((item) => item.source === "memory")
			? memoryItems.filter((item) => item.source === "memory").length
			: undefined);
	const knowledgeCount =
		stats.knowledgeCount !== undefined
			? stats.knowledgeCount + vaultItems.length
			: vaultItems.length > 0
				? vaultItems.length
				: undefined;
	return {
		...(stats.durableCount !== undefined ? { durableCount: stats.durableCount } : {}),
		...(observationCount !== undefined ? { observationCount } : {}),
		...(knowledgeCount !== undefined ? { knowledgeCount } : {}),
		memoryTitles,
		knowledgeItems: vaultItems,
		...(recall.engine ? { engine: recall.engine } : {}),
		...(recall.recallGate ? { recallGate: recall.recallGate } : {}),
		...(recall.recallRerank ? { recallRerank: recall.recallRerank } : {}),
	};
}

function cleanProposalText(raw: string): string {
	return raw
		.replaceAll(/```[\s\S]*?```/g, " ")
		.replaceAll(/^#{1,6}\s+/gm, "")
		.replaceAll(/\*\*([^*]+)\*\*/g, "$1")
		.replaceAll(/`([^`]+)`/g, "$1")
		.trim();
}

function cleanProposalLine(raw: string): string {
	return cleanProposalText(raw).replaceAll(/\s+/g, " ").trim();
}

function extractStructuredBullets(raw: string, maxItems: number): string[] {
	const cleaned = cleanProposalText(raw);
	if (!cleaned) return [];
	const lines = cleaned
		.split(/\r?\n/u)
		.map((line) =>
			line
				.replace(/^(?:[-*•]|\d+[.)])\s+/u, "")
				.replaceAll(/\s+/g, " ")
				.trim(),
		)
		.filter((line) => line.length >= 4);
	const rawUnits =
		lines.length >= 2
			? lines
			: cleaned
					.replaceAll(/\s+/g, " ")
					.split(/(?<=[。！？.!?])\s+/u)
					.map((s) => s.trim())
					.filter((s) => s.length >= 4);
	const seen = new Set<string>();
	const bullets: string[] = [];
	for (const unit of rawUnits) {
		const scrubbed = doubleScrubRecall(unit, 320);
		if (!scrubbed) continue;
		const key = scrubbed.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		bullets.push(`- ${scrubbed}`);
		if (bullets.length >= maxItems) break;
	}
	return bullets;
}

/** Extracts a clean, secret-scrubbed title and structured content preview for a memory-write-gate proposal. */
export function extractMemoryProposalDraft(
	userPrompt: string,
	assistantSummary: string,
): { readonly suggestedTitle?: string; readonly suggestedContent?: string } {
	const userClean = doubleScrubRecall(cleanProposalLine(userPrompt), 400);
	const assistantClean = doubleScrubRecall(cleanProposalLine(assistantSummary), 1_000);
	const primary = userClean || assistantClean;
	if (!primary) return {};
	const firstSentence = primary.match(/^(.+?[。！？.!?\n])(?:\s|$)/)?.[1] ?? primary;
	const suggestedTitle =
		firstSentence.length > 80 ? `${firstSentence.slice(0, 79).trimEnd()}…` : firstSentence.trim();
	const bullets = [
		...extractStructuredBullets(assistantSummary, 5),
		...(userClean && userClean !== assistantClean ? extractStructuredBullets(userPrompt, 2) : []),
	];
	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const bullet of bullets) {
		const key = bullet.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		deduped.push(bullet);
		if (deduped.length >= 6) break;
	}
	const combined =
		deduped.length > 0
			? deduped.join("\n")
			: userClean && assistantClean && assistantClean !== userClean
				? `${userClean}\n\n${assistantClean}`
				: primary;
	const suggestedContent =
		combined.length > 1_200 ? `${combined.slice(0, 1_199).trimEnd()}…` : combined.trim();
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
		proposalAssistantSummary: doubleScrubRecall(
			assistantParts.length > 1 ? assistantParts.join("\n\n") : assistantText,
			4_000,
		),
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
