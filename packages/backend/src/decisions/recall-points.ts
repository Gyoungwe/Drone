import type { DecisionPointsConfig } from "@drone/shared";
import { doubleScrubText } from "./corpus-store";
import type { Decision, DecisionPoint } from "./decision-point";
import { type DecisionQuestionId, RECALL_RERANK_MAX_CANDIDATES } from "./questions";

export const RERANK_TOP_K = 3;
export const RERANK_CANDIDATE_SUMMARY_MAX_CHARS = 200;
export const RERANK_TOTAL_CHARS_LIMIT = 2_800;

/** Maps every registered decision question id to its independent settings toggle. */
export function isDecisionQuestionEnabled(
	points: DecisionPointsConfig,
	question: DecisionQuestionId,
): boolean {
	switch (question) {
		case "bot-dispatch.v1":
			return points.turnRouting;
		case "routine-screening.v1":
			return points.routineScreening;
		case "recall-gate.v1":
			return points.recallGate;
		case "recall-rerank.v1":
			return points.recallRerank;
		case "memory-write-gate.v1":
			return points.memoryWriteGate;
		case "tool-risk.v1":
			return true;
	}
}

export interface RecallGateInput {
	readonly request: string;
	readonly projectTags?: string;
	readonly hasVault: boolean;
}

export interface RecallGateVerdict {
	readonly traceId?: string;
	readonly source: Decision["source"];
	readonly reason?: Decision["reason"];
	readonly needVault: boolean;
	readonly needSessionRecall: boolean;
	readonly needTemporal: boolean;
}

/** Pre-turn recall gate (`recall-gate.v1`): bool x 3, threshold 0.7, fallback all false. */
export async function runRecallGate(
	point: Pick<DecisionPoint, "decide">,
	input: RecallGateInput,
): Promise<RecallGateVerdict> {
	const decision = await point.decide({
		question: "recall-gate.v1",
		input: {
			request: input.request,
			projectTags: input.projectTags ?? "",
			hasVault: input.hasVault,
		},
	});
	return {
		traceId: decision.traceId,
		source: decision.source,
		reason: decision.reason,
		needVault: decision.verdicts.needVault?.value === true,
		needSessionRecall: decision.verdicts.needSessionRecall?.value === true,
		needTemporal: decision.verdicts.needTemporal?.value === true,
	};
}

export interface RecallCandidate {
	readonly id: string;
	readonly title?: string;
	readonly path?: string;
	readonly summary: string;
	readonly source: "vault" | "session" | "memory" | "temporal";
	readonly score?: number;
}

export interface RecallRerankVerdict {
	readonly traceId?: string;
	readonly source: Decision["source"];
	readonly reason?: Decision["reason"];
	readonly selected: readonly RecallCandidate[];
}

/** Formats up to 12 candidates within strict per-item (<=200) and total (<=2800) character budgets. */
export function formatRerankCandidates(candidates: readonly RecallCandidate[]): string {
	const capped = candidates.slice(0, RECALL_RERANK_MAX_CANDIDATES);
	const lines: string[] = [];
	let total = 0;
	for (let i = 0; i < capped.length; i += 1) {
		const item = capped[i];
		if (!item) continue;
		const head = `c${i}[${doubleScrubText(item.id, 40)}]: `;
		const bodyBudget = Math.max(20, RERANK_CANDIDATE_SUMMARY_MAX_CHARS - head.length);
		const summary = doubleScrubText(item.summary, bodyBudget);
		const line = `${head}${summary}`;
		const nextTotal = total + line.length + (lines.length > 0 ? 1 : 0);
		if (nextTotal > RERANK_TOTAL_CHARS_LIMIT) break;
		lines.push(line);
		total = nextTotal;
	}
	return lines.join("\n");
}

/** Batch-judges up to 12 coarse recall candidates and returns Top-3 (falls back to original Top-3). */
export async function runRecallRerank(
	point: Pick<DecisionPoint, "decide">,
	request: string,
	candidates: readonly RecallCandidate[],
): Promise<RecallRerankVerdict> {
	if (candidates.length === 0) {
		return { source: "fallback", reason: "disabled", selected: [] };
	}
	const capped = candidates.slice(0, RECALL_RERANK_MAX_CANDIDATES);
	const decision = await point.decide({
		question: "recall-rerank.v1",
		input: { request, candidates: formatRerankCandidates(capped) },
	});
	if (decision.source !== "model") {
		return {
			traceId: decision.traceId,
			source: decision.source,
			reason: decision.reason,
			selected: capped.slice(0, RERANK_TOP_K),
		};
	}
	const scored = capped
		.map((candidate, index) => {
			const verdict = decision.verdicts[`c${index}`];
			return {
				candidate,
				relevant: verdict?.value === true,
				confidence: verdict?.confidence ?? 0,
				index,
			};
		})
		.filter((item) => item.relevant)
		.sort((a, b) => b.confidence - a.confidence || a.index - b.index)
		.slice(0, RERANK_TOP_K)
		.map((item) => item.candidate);
	return {
		traceId: decision.traceId,
		source: decision.source,
		selected: scored,
	};
}

export interface MemoryWriteGateInput {
	readonly userSummary: string;
	readonly assistantSummary: string;
	readonly toolsUsed: readonly string[];
}

export interface MemoryWriteGateVerdict {
	readonly traceId?: string;
	readonly source: Decision["source"];
	readonly reason?: Decision["reason"];
	readonly worthMemory: boolean;
	readonly worthVault: boolean;
}

/** Post-turn async memory/vault write gate (`memory-write-gate.v1`): bool x 2, threshold 0.75, fallback all false. */
export async function runMemoryWriteGate(
	point: Pick<DecisionPoint, "decide">,
	input: MemoryWriteGateInput,
): Promise<MemoryWriteGateVerdict> {
	const decision = await point.decide({
		question: "memory-write-gate.v1",
		input: {
			userSummary: input.userSummary,
			assistantSummary: input.assistantSummary,
			toolsUsed: input.toolsUsed.join(", "),
		},
	});
	return {
		traceId: decision.traceId,
		source: decision.source,
		reason: decision.reason,
		worthMemory: decision.verdicts.worthMemory?.value === true,
		worthVault: decision.verdicts.worthVault?.value === true,
	};
}
