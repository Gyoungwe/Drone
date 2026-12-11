import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { isTemporalRecallTool } from "../src/router/recall-corpus-bridge.ts";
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
					c0: { value: true, confidence: 0.96 },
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
				summary: "Normalize DESeq2 counts with batch effects and use padj < 0.05",
				source: "vault",
			},
			{
				id: "v2",
				title: "Batch Correction",
				path: "notes/batch.md",
				summary: "Correct batch effects before DESeq2 normalization with ComBat-seq",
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
		expect(pre.trace.injectedCandidates.map((c) => c.id)).toEqual(["v1", "v2"]);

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
			async () =>
				JSON.stringify({
					suggestedTitle: "Use ComBat-seq before DESeq2",
					suggestedContent: "- Normalize with batch effects included.",
				}),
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

function registerLargeVaultCandidates(pi: ExtensionAPI): void {
	pi.events.on(RECALL_CANDIDATES_CHANNEL, (raw) => {
		const req = raw as RecallCandidatesRequest;
		req.setHasVault?.(true);
		if (!req.needVault) return;
		req.add(
			Array.from({ length: 16 }, (_, i) => ({
				id: `cand-${i}`,
				title: `Note ${i}`,
				path: `notes/cand-${i}.md`,
				summary: `Body ${"Z".repeat(400)}`,
				source: "vault" as const,
			})),
		);
	});
}

describe("T860: harness recall-hooks bounds, dual-signal filtering & long-reply citations", () => {
	it("caps >12 candidates, rejects low-confidence and unrelated candidates, and skips unavailable citations", async () => {
		const { pi } = makeFakePi();
		const ctx = makeFakeCtx();
		const outcomes: RecallOutcomeEvent[] = [];
		registerLargeVaultCandidates(pi);
		pi.events.on(RECALL_OUTCOME_CHANNEL, (raw) => outcomes.push(raw as RecallOutcomeEvent));

		let observedCandidatesPayload = "";
		let observedQuestionCount = 0;
		const lowConfRerank = vi.fn(
			async (
				state: Readonly<Record<string, string>>,
				questions: Readonly<Record<string, unknown>>,
			): Promise<Record<string, { value: boolean; confidence: number }>> => {
				if (questions.needVault) {
					return {
						needVault: { value: true, confidence: 0.9 },
						needSessionRecall: { value: false, confidence: 0.9 },
						needTemporal: { value: false, confidence: 0.9 },
					};
				}
				observedCandidatesPayload = state.candidates ?? "";
				observedQuestionCount = Object.keys(questions).length;
				return Object.fromEntries(Object.keys(questions).map((k) => [k, { value: true, confidence: 0.5 }]));
			},
		);

		const pre = await runPreTurnRecall(
			pi,
			ctx,
			{
				threshold: 0.6,
				jev: { provider: "typesafe", model: "jev-latest", recallGate: true, recallRerank: true },
			},
			"Compare all protocols",
			["genomics"],
			[],
			lowConfRerank,
		);
		expect(observedQuestionCount).toBeLessThanOrEqual(12);
		expect(observedCandidatesPayload.length).toBeLessThanOrEqual(2_800);
		for (const line of observedCandidatesPayload.split("\n")) expect(line.length).toBeLessThanOrEqual(200);
		expect(pre.trace.injectedCandidates).toEqual([]);

		await runPostTurnRecallAndMemoryGate(
			pi,
			ctx,
			{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", memoryWriteGate: true } },
			pre.trace,
			[{ role: "assistant", content: `${"Intro text. ".repeat(80)} See notes/cand-1.md for details.` }],
			async () => {
				throw new Error("classifier down");
			},
		);
		expect(outcomes.find((o) => o.question === "recall-rerank.v1")?.citedCandidates).toBeUndefined();
	});
});

describe("T860: harness recall-hooks fault isolation", () => {
	it("absorbs registry and listener errors without rejecting pre-turn or post-turn recall hooks", async () => {
		const { pi } = makeFakePi();
		const badCtx = {
			cwd: "/tmp/proj",
			modelRegistry: {
				findOfType: () => ({ id: "jev-latest" }),
				getApiKeyForProvider: async () => {
					throw new Error("keychain locked");
				},
				classify: vi.fn(),
			},
		} as unknown as ExtensionContext;
		const badPre = await runPreTurnRecall(
			pi,
			badCtx,
			{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", recallGate: true } },
			"Check vault",
			[],
			[],
		);
		expect(badPre.contextBlock).toBeUndefined();
		await expect(
			runPostTurnRecallAndMemoryGate(
				pi,
				badCtx,
				{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", memoryWriteGate: true } },
				badPre.trace,
				[],
			),
		).resolves.toBeUndefined();
	});
});

describe("Wave U1: decoupled calledTemporalRecall signal", () => {
	it("marks calledHarnessRecall=true and calledTemporalRecall=false for plain harness_recall calls", async () => {
		const { pi } = makeFakePi();
		const outcomes: Array<Record<string, unknown>> = [];
		pi.events.on(RECALL_OUTCOME_CHANNEL, (p) => outcomes.push(p as Record<string, unknown>));
		const ctx = { cwd: "/tmp/proj", modelRegistry: {} } as unknown as ExtensionContext;
		await runPostTurnRecallAndMemoryGate(
			pi,
			ctx,
			{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", memoryWriteGate: false } },
			{ gateTraceId: "gate-plain", injectedCandidates: [], userPrompt: "Check earlier result" },
			[
				{
					role: "assistant",
					content: [{ type: "toolCall", name: "harness_recall", arguments: { query: "DESeq2" } }],
				},
				{ role: "toolResult", toolName: "harness_recall", content: "ok", details: { scope: "session" } },
			],
		);
		expect(outcomes.find((o) => o.question === "recall-gate.v1")).toMatchObject({
			traceId: "gate-plain",
			calledHarnessRecall: true,
			calledTemporalRecall: false,
		});
	});

	it("marks calledTemporalRecall=true when harness_recall carries temporal arguments or temporal tool is invoked", async () => {
		const { pi } = makeFakePi();
		const outcomes: Array<Record<string, unknown>> = [];
		pi.events.on(RECALL_OUTCOME_CHANNEL, (p) => outcomes.push(p as Record<string, unknown>));
		const ctx = { cwd: "/tmp/proj", modelRegistry: {} } as unknown as ExtensionContext;
		await runPostTurnRecallAndMemoryGate(
			pi,
			ctx,
			{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", memoryWriteGate: false } },
			{ gateTraceId: "gate-temporal-arg", injectedCandidates: [], userPrompt: "What changed since Monday?" },
			[
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							name: "harness_recall",
							arguments: { query: "batch", since: "2026-12-01" },
						},
					],
				},
			],
		);
		expect(outcomes.find((o) => o.traceId === "gate-temporal-arg")).toMatchObject({
			calledHarnessRecall: true,
			calledTemporalRecall: true,
		});

		await runPostTurnRecallAndMemoryGate(
			pi,
			ctx,
			{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", memoryWriteGate: false } },
			{ gateTraceId: "gate-temporal-tool", injectedCandidates: [], userPrompt: "Timeline check" },
			[{ role: "toolResult", toolName: "harness_temporal_recall", content: "ok" }],
		);
		expect(outcomes.find((o) => o.traceId === "gate-temporal-tool")).toMatchObject({
			calledHarnessRecall: false,
			calledTemporalRecall: true,
		});
	});
});

describe("Wave U1: isTemporalRecallTool negative & structured-range boundaries", () => {
	it("rejects blank/malformed/non-temporal payloads and accepts structured non-empty timeRange", () => {
		const neg: unknown[] = [
			undefined,
			null,
			"",
			"{malformed",
			["since"],
			{ query: "q", since: "   ", before: "" },
			{ query: "q", temporal: "true" },
			{ query: "q", temporal: false },
			{ query: "q", mode: "session" },
			{ query: "q", timeRange: { from: "  " } },
		];
		for (const payload of neg) expect(isTemporalRecallTool("harness_recall", payload)).toBe(false);
		expect(
			isTemporalRecallTool(
				"harness_recall",
				JSON.stringify({ query: "q", timeRange: { from: "2026-12-01" } }),
			),
		).toBe(true);
		expect(isTemporalRecallTool("harness_recall", { mode: "temporal" })).toBe(true);
		expect(isTemporalRecallTool("harness_recall", { temporal: true })).toBe(true);
	});
});
