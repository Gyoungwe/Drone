import { basename } from "node:path";
import { redactRecall } from "../recall/index.ts";
import { scrubText } from "../scrub-secrets.ts";

export const RECALL_CANDIDATES_CHANNEL = "drone:harness/recall-candidates/v1";
export const RECALL_OUTCOME_CHANNEL = "drone:harness/recall-outcome/v1";
export const MEMORY_PROPOSAL_CHANNEL = "drone:harness/memory-proposal/v1";
export const MEMORY_PROPOSAL_ENTRY = "drone-memory-proposal-v1";
export const MEMORY_PROPOSAL_SKIP_ENTRY = "drone-memory-proposal-skip-v1";
export const RECALL_MESSAGE_TYPE = "drone-recall-context";
export const RECALL_INJECT_MAX_CHARS = 1_200;

export type RecallErrorKind =
	| "timeout"
	| "budget_exhausted"
	| "parse_error"
	| "model_unavailable"
	| "aborted"
	| "unknown";

export interface RecallMemoryStats {
	readonly durableCount?: number;
	readonly observationCount?: number;
	readonly knowledgeCount?: number;
}

export interface RecallCandidateItem {
	readonly id: string;
	readonly title?: string;
	readonly path?: string;
	readonly summary: string;
	readonly source: "vault" | "session" | "memory" | "temporal";
	/** Set only by a provider that has already verified the candidate's current-project ownership. */
	readonly projectScoped?: boolean;
	readonly scope?: "project" | "shared";
	readonly matchedScope?: "project" | "shared" | "other-project";
	readonly projectId?: string;
	readonly lexicalScore?: number;
	readonly projectTag?: string;
	readonly projectPath?: string;
}

export interface RecallCandidatesRequest {
	readonly v: 1;
	readonly query: string;
	readonly memoryQuery?: string;
	readonly sessionId?: string;
	readonly projectTrusted?: boolean;
	readonly projectTags?: readonly string[];
	readonly activeSessionBefore?: number;
	readonly includeMemory?: boolean;
	readonly needVault: boolean;
	readonly needSessionRecall: boolean;
	readonly needTemporal: boolean;
	readonly limit: number;
	add(items: readonly RecallCandidateItem[]): void;
	setHasVault?(hasVault: boolean): void;
	setMemoryStats?(stats: RecallMemoryStats): void;
	/** Optional async provider registration; host listeners may pass a promise resolved within timeout. */
	waitUntil?(promise: Promise<unknown>): void;
}

export type OutcomeUserAction = "accepted" | "edited" | "rejected" | "overridden" | "ignored" | "dismissed";

export interface RecallOutcomeEvent {
	readonly v: 1;
	readonly traceId: string;
	readonly question: "recall-gate.v1" | "recall-rerank.v1" | "bot-dispatch.v1" | "memory-write-gate.v1";
	readonly licenseTier: "user-outcome";
	readonly calledKnowledgeSearch?: boolean;
	readonly calledHarnessRecall?: boolean;
	readonly calledTemporalRecall?: boolean;
	readonly citedCandidates?: readonly string[];
	readonly candidateSlots?: Readonly<Record<string, string>>;
	readonly userAction?: OutcomeUserAction | null;
	readonly targetRoute?: string;
}

export interface MemoryProposalEvent {
	readonly v: 1;
	readonly traceId: string;
	readonly worthMemory: boolean;
	readonly worthVault: boolean;
	readonly suggestedTitle?: string;
	readonly suggestedContent?: string;
}

export type RecallDecisionEngine = "laya-local" | "hosted-jev";
export type MemoryProposalSkipReason = "low-information" | "cooldown" | "summary-unavailable";

export interface RecallGateSummary {
	readonly needVault: boolean;
	readonly needSessionRecall: boolean;
	readonly needTemporal: boolean;
	readonly confidences?: {
		readonly needVault?: number;
		readonly needSessionRecall?: number;
		readonly needTemporal?: number;
	};
	readonly fallbackReason?: string;
	readonly errorKind?: RecallErrorKind;
	readonly latencyMs?: number;
}

export interface RecallRerankSummary {
	readonly totalCandidates: number;
	readonly keptCount: number;
	readonly modelConfidence?: number;
	readonly titles?: readonly string[];
	readonly fallbackReason?: string;
	readonly errorKind?: RecallErrorKind;
	readonly latencyMs?: number;
}

export interface TurnRecallTrace {
	readonly gateTraceId?: string;
	readonly rerankTraceId?: string;
	readonly dispatchTraceId?: string;
	readonly suggestedBot?: string;
	readonly injectedCandidates: readonly RecallCandidateItem[];
	readonly rerankCandidateSlots?: Readonly<Record<string, string>>;
	readonly userPrompt: string;
	/** Higher-budget scrubbed user prompt reserved for post-turn memory proposal summarization. */
	readonly proposalUserPrompt?: string;
}

export interface PreTurnRecallResult {
	readonly projectTags: string;
	readonly contextBlock?: string;
	readonly engine?: RecallDecisionEngine;
	readonly recallGate?: RecallGateSummary;
	readonly recallRerank?: RecallRerankSummary;
	readonly memoryStats?: RecallMemoryStats;
	readonly trace: TurnRecallTrace;
}

export const boolQuestion = (instructions: string) => ({
	type: "bool" as const,
	instructions,
	criteria: { true: "Yes", false: "No" },
});

export const GATE_QUESTIONS = {
	needVault: boolQuestion("Does this request benefit from searching the local knowledge vault?"),
	needSessionRecall: boolQuestion("Does this request need prior session or MEMORY.md recall?"),
	needTemporal: boolQuestion(
		"Does this request ask about recent/previous experiment timelines or conclusions?",
	),
};

export const MEMORY_QUESTIONS = {
	worthMemory: boolQuestion(
		"Did this turn produce a reusable rule, preference, conclusion, or pitfall worth MEMORY.md?",
	),
	worthVault: boolQuestion(
		"Did this turn produce verified domain knowledge worth a knowledge vault candidate card?",
	),
};

export function doubleScrubRecall(text: string, limit: number): string {
	return scrubText(redactRecall(text), limit);
}

/** Builds a compact, scrubbed project-tag line (<=300 chars) shared by recall-gate and bot-dispatch. */
export function buildProjectTags(cwd: string, expandedDomains: Iterable<string>): string {
	const dirName = basename(cwd || "");
	const domains = [...expandedDomains].slice(0, 8);
	const parts = [dirName ? `project:${dirName}` : "", ...domains.map((d) => `domain:${d}`)].filter(Boolean);
	return doubleScrubRecall(parts.join(", "), 300);
}
