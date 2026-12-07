import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	MEMORY_PROPOSAL_CHANNEL,
	MEMORY_PROPOSAL_ENTRY,
	RECALL_CANDIDATES_CHANNEL,
	RECALL_INJECT_MAX_CHARS,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidatesRequest,
	type RecallOutcomeEvent,
	runPostTurnRecallAndMemoryGate,
	runPreTurnRecall,
} from "../src/router/recall-hooks.ts";

function makeFakePi() {
	const listeners = new Map<string, ((payload: unknown) => void)[]>();
	const entries: Array<{ type: string; data: unknown }> = [];
	const pi = {
		events: {
			on: (channel: string, fn: (payload: unknown) => void) => {
				const arr = listeners.get(channel) ?? [];
				arr.push(fn);
				listeners.set(channel, arr);
				return () => undefined;
			},
			emit: (channel: string, payload: unknown) => {
				for (const fn of listeners.get(channel) ?? []) fn(payload);
			},
		},
		appendEntry: (type: string, data: unknown) => {
			entries.push({ type, data });
		},
	};
	return { pi: pi as unknown as ExtensionAPI, entries };
}

function makeFakeCtx(cwd = "/tmp/my-rna-project"): ExtensionContext {
	return {
		cwd,
		modelRegistry: {
			findOfType: () => undefined,
			getApiKeyForProvider: async () => undefined,
			classify: vi.fn(),
		},
	} as unknown as ExtensionContext;
}

function makeRecallClassifier() {
	return vi.fn(
		async (
			_state: Readonly<Record<string, string>>,
			questions: Readonly<Record<string, unknown>>,
		): Promise<Record<string, { value: boolean; confidence: number }>> => {
			if (questions.needVault) {
				return {
					needVault: { value: true, confidence: 0.91 },
					needSessionRecall: { value: false, confidence: 0.88 },
					needTemporal: { value: false, confidence: 0.89 },
				};
			}
			if (questions.c0) {
				return {
					c0: { value: false, confidence: 0.9 },
					c1: { value: true, confidence: 0.95 },
					c2: { value: true, confidence: 0.84 },
					c3: { value: true, confidence: 0.72 },
				};
			}
			return {
				worthMemory: { value: true, confidence: 0.88 },
				worthVault: { value: false, confidence: 0.91 },
			};
		},
	);
}

function registerSampleVaultCandidates(pi: ExtensionAPI): void {
	pi.events.on(RECALL_CANDIDATES_CHANNEL, (raw) => {
		const req = raw as RecallCandidatesRequest;
		req.setHasVault?.(true);
		if (!req.needVault) return;
		req.add([
			{ id: "v0", title: "Alpha", path: "notes/alpha.md", summary: `A ${"x".repeat(500)}`, source: "vault" },
			{
				id: "v1",
				title: "DESeq2 Protocol",
				path: "notes/deseq2.md",
				summary: "Use padj < 0.05",
				source: "vault",
			},
			{
				id: "v2",
				title: "Batch Correction",
				path: "notes/batch.md",
				summary: "Apply ComBat-seq",
				source: "vault",
			},
			{ id: "v3", title: "QC Checklist", path: "notes/qc.md", summary: "Check RIN > 8", source: "vault" },
		]);
	});
}

describe("T860: harness recall-hooks (pre-turn gate+rerank & post-turn async memory-write-gate)", () => {
	it("runs recall-gate + recall-rerank, injects bounded Top-3 context, and backfills outcomes on agent_end", async () => {
		const { pi, entries } = makeFakePi();
		const ctx = makeFakeCtx();
		const outcomes: RecallOutcomeEvent[] = [];
		const proposals: unknown[] = [];
		registerSampleVaultCandidates(pi);
		pi.events.on(RECALL_OUTCOME_CHANNEL, (raw) => outcomes.push(raw as RecallOutcomeEvent));
		pi.events.on(MEMORY_PROPOSAL_CHANNEL, (raw) => proposals.push(raw));
		const classifier = makeRecallClassifier();

		const pre = await runPreTurnRecall(
			pi,
			ctx,
			{
				threshold: 0.6,
				jev: { provider: "typesafe", model: "jev-latest", recallGate: true, recallRerank: true },
			},
			"How should we normalize DESeq2 with batch effects?",
			["genomics"],
			[],
			classifier,
		);
		expect(pre.projectTags).toContain("project:my-rna-project");
		expect(pre.projectTags).toContain("domain:genomics");
		expect(pre.contextBlock?.length ?? 0).toBeGreaterThan(0);
		expect(pre.contextBlock?.length ?? 0).toBeLessThanOrEqual(RECALL_INJECT_MAX_CHARS);
		expect(pre.trace.injectedCandidates.map((c) => c.id)).toEqual(["v1", "v2", "v3"]);

		await runPostTurnRecallAndMemoryGate(
			pi,
			ctx,
			{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", memoryWriteGate: true } },
			pre.trace,
			[
				{ role: "toolResult", toolName: "knowledge_search", content: "ok" },
				{ role: "assistant", content: "Based on notes/deseq2.md and ComBat-seq, use padj < 0.05." },
			],
			classifier,
		);
		expect(outcomes).toHaveLength(2);
		expect(outcomes[0]).toMatchObject({ question: "recall-gate.v1", calledKnowledgeSearch: true });
		expect(outcomes[1]).toMatchObject({ question: "recall-rerank.v1", citedCandidates: ["notes/deseq2.md"] });
		expect(proposals).toHaveLength(1);
		expect(entries[0]?.type).toBe(MEMORY_PROPOSAL_ENTRY);
	});

	it("respects point-level disable switches with zero classifier calls", async () => {
		const { pi } = makeFakePi();
		const ctx = makeFakeCtx();
		const classifier = vi.fn();

		const pre = await runPreTurnRecall(
			pi,
			ctx,
			{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", recallGate: false } },
			"Check vault notes",
			[],
			[],
			classifier,
		);
		expect(pre.contextBlock).toBeUndefined();
		expect(classifier).not.toHaveBeenCalled();
	});
});
