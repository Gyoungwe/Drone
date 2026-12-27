import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix as posixPath, resolve } from "node:path";
import { scrubText } from "@gyoungwe/drone-contracts";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { redactRecall } from "../recall/index.ts";

export const VAULT_CANDIDATES_CHANNEL = "pi-knowledge:recall-candidates/v1";
export const RECALL_OUTCOME_CHANNEL = "pi-fastbrain:outcome/v1";
export const RECALL_MESSAGE_TYPE = "drone-recall-context";
export const RECALL_INJECT_MAX_CHARS = 1_200;

export type RecallErrorKind =
	| "timeout"
	| "budget_exhausted"
	| "parse_error"
	| "model_unavailable"
	| "aborted"
	| "unknown";

export interface RecallCandidateItem {
	readonly id: string;
	readonly title?: string;
	readonly path?: string;
	readonly summary: string;
	readonly source: "vault" | "session" | "temporal" | "memory";
	/** Set only by a provider that has already verified the candidate's current-project ownership. */
	readonly projectScoped?: boolean;
	readonly scope?: "project" | "shared";
	readonly matchedScope?: "project" | "shared" | "other-project";
	readonly projectId?: string;
	readonly lexicalScore?: number;
	readonly vectorScore?: number;
	readonly projectTag?: string;
	readonly projectPath?: string;
	readonly savedAt?: string;
	readonly sentAt?: string;
}

export interface RecallCandidatesRequest {
	readonly v: 1;
	readonly query: string;
	readonly sessionId?: string;
	readonly cwd?: string;
	readonly projectTrusted?: boolean;
	readonly projectTags?: readonly string[];
	readonly needVault: boolean;
	readonly needSessionRecall: boolean;
	readonly needTemporal: boolean;
	readonly limit: number;
	add(items: readonly RecallCandidateItem[]): void;
	setHasVault?(hasVault: boolean): void;
	setKnowledgeCount?(count: number): void;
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

export type RecallDecisionEngine = "laya-local" | "hosted-jev";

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
	readonly degradedToLexical?: boolean;
	readonly embeddingUnavailableReason?: string;
}

export interface RecallRerankSummary {
	readonly totalCandidates: number;
	readonly keptCount: number;
	readonly modelConfidence?: number;
	readonly titles?: readonly string[];
	readonly fallbackReason?: string;
	readonly errorKind?: RecallErrorKind;
	readonly latencyMs?: number;
	readonly degradedToLexical?: boolean;
	readonly embeddingUnavailableReason?: string;
}

export interface TurnRecallTrace {
	readonly gateTraceId?: string;
	readonly rerankTraceId?: string;
	readonly dispatchTraceId?: string;
	readonly suggestedBot?: string;
	readonly injectedCandidates: readonly RecallCandidateItem[];
	readonly rerankCandidateSlots?: Readonly<Record<string, string>>;
	readonly userPrompt: string;
}

export interface PreTurnRecallResult {
	readonly projectTags: string;
	readonly contextBlock?: string;
	readonly engine?: RecallDecisionEngine;
	readonly recallGate?: RecallGateSummary;
	readonly recallRerank?: RecallRerankSummary;
	readonly knowledgeCount?: number;
	readonly degradedToLexical?: boolean;
	readonly embeddingUnavailableReason?: string;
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

function resolveExistingPrefix(absPath: string): string {
	const tail: string[] = [];
	let cur = absPath;
	while (!lstatSync(cur, { throwIfNoEntry: false })) {
		const parent = dirname(cur);
		if (parent === cur) return absPath;
		tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
		cur = parent;
	}
	try {
		const real = realpathSync.native(cur);
		return tail.length > 0 ? join(real, ...tail) : real;
	} catch {
		return absPath;
	}
}

export function normalizeProjectPath(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) return "";
	const slashed = trimmed.replaceAll("\\", "/");
	if (!/^[A-Za-z]:\//.test(slashed) && !slashed.startsWith("/")) return "";
	const base = isAbsolute(trimmed) ? resolveExistingPrefix(resolve(trimmed)) : slashed;
	const norm = posixPath.normalize(base.replaceAll("\\", "/"));
	if (norm === "/" || /^[A-Za-z]:\/?$/.test(norm)) return "";
	const stripped = norm.replace(/\/+$/, "");
	return stripped ? foldPath(stripped) : "";
}

export function isForeignProjectCandidate(
	item: RecallCandidateItem,
	currentCwd: string | undefined,
): boolean {
	if (item.matchedScope === "other-project") return true;
	if (item.scope === "project" && item.projectScoped === false) return true;
	const cur = currentCwd?.trim() ? normalizeProjectPath(currentCwd) : "";
	if (item.projectPath !== undefined) {
		const itemPath = cur ? normalizeProjectPath(item.projectPath) : "";
		return !itemPath || cur !== itemPath;
	}
	if (item.scope === "project" || item.projectScoped === true) {
		return !cur || (item.scope === "project" && item.projectScoped !== true);
	}
	return false;
}
