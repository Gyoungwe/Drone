import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DECISION_CORPUS_CHANNEL,
	MEMORY_PROPOSAL_CHANNEL,
	RECALL_CANDIDATES_CHANNEL,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	runPostTurnRecallAndMemoryGate,
	runPreTurnRecall,
} from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCalibrationFile } from "../src/decisions/calibration";
import { CORPUS_DIR_NAME, parseCorpusJsonl } from "../src/decisions/corpus-store";
import { createDecisionPoint } from "../src/decisions/decision-point";
import { classifyLicenseTier } from "../src/decisions/teacher-judge";
import { createTeacherRunner } from "../src/decisions/teacher-runner-factory";
import { attachHarnessDecisionBridge, MemoryProposalQueue } from "../src/extensions/harness-decision-bridge";
import { runOneShotText } from "../src/session-engine/one-shot-text";
import type { EventBus, ModelRuntime } from "../src/session-engine/sdk";

type RuntimeModel = Parameters<ModelRuntime["completeSimple"]>[0];
const dirs: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeAgentDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-t864-edge-"));
	dirs.push(dir);
	return dir;
};

function makeBus() {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const bus: EventBus = {
		on: (channel: string, fn: (payload: unknown) => void) => {
			const set = listeners.get(channel) ?? new Set();
			set.add(fn);
			listeners.set(channel, set);
			return () => set.delete(fn);
		},
		emit: (channel: string, payload: unknown) => {
			for (const fn of [...(listeners.get(channel) ?? [])]) fn(payload);
		},
	};
	return { bus, pi: { events: bus, appendEntry: vi.fn() } as unknown as ExtensionAPI };
}

const makeCtx = () =>
	({
		cwd: "/work/bio",
		isProjectTrusted: () => true,
		modelRegistry: {
			findOfType: () => undefined,
			getApiKeyForProvider: async () => undefined,
			classify: vi.fn(),
		},
	}) as unknown as ExtensionContext;

const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function emitVaultQuery(bus: EventBus, query: string) {
	const added: RecallCandidateItem[] = [];
	const waits: Promise<unknown>[] = [];
	let hasVault = false;
	bus.emit(RECALL_CANDIDATES_CHANNEL, {
		v: 1,
		query,
		projectTrusted: true,
		needVault: true,
		needSessionRecall: false,
		needTemporal: false,
		limit: 8,
		add: (items) => added.push(...items),
		setHasVault: (v) => {
			hasVault = v;
		},
		waitUntil: (p) => waits.push(p),
	} satisfies RecallCandidatesRequest);
	await Promise.all(waits);
	return { added, hasVault };
}

function corpusRow(
	traceId: string,
	question: string,
	input: Record<string, unknown>,
	verdicts: Record<string, unknown>,
	outcome: Record<string, unknown>,
) {
	return JSON.stringify({
		v: 1,
		traceId,
		t: "2026-12-07T00:00:00.000Z",
		question,
		input,
		jev: { model: "jev", source: "model", verdicts },
		teacher: null,
		outcome: { licenseTier: "user-outcome", ...outcome },
	});
}

function makeStrictPiKnowledgeMock(projectRoot: string) {
	return {
		query: vi.fn(async (query: string, input: unknown) => {
			if (query === "binding") return { vaultId: "v-1", revision: 7, vault: "/vault/lab" };
			if ((input as { revision?: number }).revision !== 7) throw new Error("Knowledge binding changed");
			return {
				hits: [
					{
						path: "notes/deseq2.md",
						projectPath: projectRoot,
						scope: "project",
						title: "DESeq2",
						text: `Use padj < 0.05 with sk-live-secret12345678901234567890 ${"Z".repeat(300)}`,
					},
				],
			};
		}),
	};
}
const CALIBRATION_EDGE_JSONL = [
	corpusRow(
		"mem-neg-accept",
		"memory-write-gate.v1",
		{ userSummary: "hi", assistantSummary: "hello", toolsUsed: "" },
		{ worthMemory: [false, 0.95], worthVault: [false, 0.96] },
		{ userAction: "accepted" },
	),
	corpusRow(
		"mem-neg-reject",
		"memory-write-gate.v1",
		{ userSummary: "hi", assistantSummary: "hello", toolsUsed: "" },
		{ worthMemory: [false, 0.9], worthVault: [false, 0.9] },
		{ userAction: "rejected" },
	),
	corpusRow(
		"bot-bad-override",
		"bot-dispatch.v1",
		{ request: "help", candidates: "analysis/differential-expression" },
		{ route: ["analysis/differential-expression", 0.9] },
		{ userAction: "overridden", targetRoute: "evil/nonexistent" },
	),
	corpusRow(
		"bot-unknown-accept",
		"bot-dispatch.v1",
		{ request: "help", candidates: "analysis/differential-expression" },
		{ route: ["evil/unknown", 0.9] },
		{ userAction: "accepted" },
	),
	corpusRow(
		"rr-slots",
		"recall-rerank.v1",
		{ request: "qc", candidates: "c0[des]: short\nc1[deseq2]: rna qc" },
		{ c0: [false, 0.9], c1: [true, 0.9] },
		{
			citedCandidates: ["notes/rna-qc.md"],
			candidateSlots: { c0: "qc.md", c1: "notes/rna-qc.md", c99: "x" },
		},
	),
].join("\n");

async function emitMalformedAndValidEvents(bus: EventBus) {
	const baseJev = { model: "typesafe/jev", source: "model", verdicts: { needVault: [true, 0.9] } };
	bus.emit(DECISION_CORPUS_CHANNEL, { v: 1, traceId: "bad-q", question: "../evil", input: {}, jev: baseJev });
	bus.emit(DECISION_CORPUS_CHANNEL, {
		v: 1,
		traceId: "bad-v",
		question: "recall-gate.v1",
		input: {},
		jev: { model: "jev", source: "model", verdicts: { needVault: true } },
	});
	bus.emit(DECISION_CORPUS_CHANNEL, {
		v: 1,
		traceId: "good-scrub",
		question: "recall-gate.v1",
		input: {
			request: "Check ghp_1234567890abcdefghijklmnopqrstuvwxyz1234",
			projectTags: "project:lab",
			hasVault: true,
			unauthorizedSecretBody: "MUST_NEVER_PERSIST",
		},
		jev: baseJev,
	});
	bus.emit(RECALL_OUTCOME_CHANNEL, {
		v: 1,
		traceId: "good-scrub",
		question: "recall-gate.v1",
		calledKnowledgeSearch: "not-a-bool",
		citedCandidates: { broken: true },
		candidateSlots: { c0: 123 },
	});
	bus.emit(RECALL_OUTCOME_CHANNEL, {
		v: 1,
		traceId: "good-scrub",
		question: "recall-gate.v1",
		calledKnowledgeSearch: true,
	});
	await flush(80);
}

async function verifyOneShotTimerAndAbort() {
	const clearSpy = vi.spyOn(globalThis, "clearTimeout");
	const fast = await runOneShotText(
		{
			completeSimple: vi.fn(async () => ({
				stopReason: "stop",
				content: [{ type: "text", text: '{"expected":{},"rationale":"ok"}' }],
			})) as unknown as ModelRuntime["completeSimple"],
		},
		{
			model: { provider: "ollama", id: "gemma-4-12b" } as RuntimeModel,
			prompt: "j",
			maxTokens: 64,
			timeoutMs: 10_000,
		},
	);
	expect(fast?.model).toBe("ollama/gemma-4-12b");
	expect(classifyLicenseTier(fast?.model ?? "")).toBe("open-weights");
	expect(clearSpy).toHaveBeenCalled();

	let signal: AbortSignal | undefined;
	const timedOut = await runOneShotText(
		{
			completeSimple: vi.fn((_m: unknown, _c: unknown, opts?: { signal?: AbortSignal }) => {
				signal = opts?.signal;
				return new Promise(() => undefined);
			}) as unknown as ModelRuntime["completeSimple"],
		},
		{
			model: { provider: "anthropic", id: "claude-sonnet-4" } as RuntimeModel,
			prompt: "j",
			maxTokens: 64,
			timeoutMs: 25,
		},
	);
	expect(timedOut).toBeUndefined();
	expect(signal?.aborted).toBe(true);
}

describe("T864 audit: Vault pi-knowledge contract & timeout", () => {
	it("passes binding.revision to search and extracts scrubbed hit.text <=200 chars", async () => {
		const projectRoot = makeAgentDir();
		const { bus } = makeBus();
		const detach = attachHarnessDecisionBridge(bus, "s1", projectRoot, {
			knowledge: makeStrictPiKnowledgeMock(projectRoot),
			projectTrusted: true,
			vaultTimeoutMs: 500,
		});
		try {
			const res = await emitVaultQuery(bus, "deseq2 padj");
			expect(res.hasVault).toBe(true);
			expect(res.added).toHaveLength(1);
			expect(res.added[0]?.summary.length ?? 0).toBeLessThanOrEqual(200);
			expect(res.added[0]?.summary).toContain("Use padj < 0.05");
			expect(res.added[0]?.summary).not.toContain("sk-live-secret");
		} finally {
			detach();
		}
	});

	it("degrades silently on timeout and blocks stale post-timeout search calls", async () => {
		const projectRoot = makeAgentDir();
		let resolveLateBinding: ((v: unknown) => void) | undefined;
		const slowKnowledge = {
			query: vi.fn((query: string) =>
				query === "binding"
					? new Promise((r) => (resolveLateBinding = r))
					: Promise.resolve({ hits: [{ path: "late.md", text: "should never run" }] }),
			),
		};
		const { bus } = makeBus();
		const detach = attachHarnessDecisionBridge(bus, "s2", projectRoot, {
			knowledge: slowKnowledge,
			projectTrusted: true,
			vaultTimeoutMs: 25,
		});
		try {
			const res = await emitVaultQuery(bus, "timeout test");
			resolveLateBinding?.({ vaultId: "v-late", revision: 9, vault: "/vault/late" });
			await flush(40);
			expect(res.hasVault).toBe(false);
			expect(res.added).toHaveLength(0);
			expect(slowKnowledge.query).toHaveBeenCalledTimes(1);
		} finally {
			detach();
		}
	});
});

describe("T864 audit: bridge payload hardening & proposal cap", () => {
	it("rejects malformed corpus/outcome payloads and enforces egress whitelist + double scrub", async () => {
		const agentDir = makeAgentDir();
		const { bus } = makeBus();
		const point = createDecisionPoint({ agentDir: () => agentDir });
		await point.saveSettings({ enabled: true, corpusCaptureEnabled: true });
		const detach = attachHarnessDecisionBridge(bus, "s3", "/work/bio", { decisionModel: point });
		try {
			await emitMalformedAndValidEvents(bus);
			const rows = parseCorpusJsonl(
				readFileSync(join(agentDir, "drone", CORPUS_DIR_NAME, "recall-gate.v1.jsonl"), "utf8"),
			);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.input).not.toHaveProperty("unauthorizedSecretBody");
			expect(JSON.stringify(rows[0])).not.toContain("ghp_1234567890");
			expect(rows[0]?.outcome?.calledKnowledgeSearch).toBe(true);
		} finally {
			detach();
		}
	});

	it("ignores blank/empty proposals and caps MemoryProposalQueue at 50 FIFO", () => {
		const { bus } = makeBus();
		const queue = new MemoryProposalQueue();
		const detach = attachHarnessDecisionBridge(bus, "s4", "/work/bio", {
			onMemoryProposal: (p) => queue.add(p),
		});
		try {
			bus.emit(MEMORY_PROPOSAL_CHANNEL, { v: 1, traceId: "  ", worthMemory: true, worthVault: false });
			bus.emit(MEMORY_PROPOSAL_CHANNEL, { v: 1, traceId: "empty", worthMemory: false, worthVault: false });
			for (let i = 0; i < 60; i += 1) {
				bus.emit(MEMORY_PROPOSAL_CHANNEL, { v: 1, traceId: `p-${i}`, worthMemory: true, worthVault: false });
			}
			expect(queue.list()).toHaveLength(50);
			expect(queue.list()[0]?.traceId).toBe("p-10");
		} finally {
			detach();
		}
	});
});

describe("T864 audit: one-shot timer/abort & calibration", () => {
	it("clears timer on completion, aborts on timeout, and guards invalid models", async () => {
		await verifyOneShotTimerAndAbort();
		const badRunner = createTeacherRunner({
			getActiveModel: () => ({ provider: "", id: "gemma-4-12b" }) as RuntimeModel,
			getModelRuntime: async () => ({
				getModel: vi.fn(),
				completeSimple: vi.fn() as unknown as ModelRuntime["completeSimple"],
			}),
		});
		await expect(badRunner({ prompt: "x", maxTokens: Number.NaN })).resolves.toBeUndefined();
	});

	it("prevents short-path substring citation collisions and rejects ambiguous calibration labels", async () => {
		const { bus, pi } = makeBus();
		const outcomes: unknown[] = [];
		bus.on(RECALL_OUTCOME_CHANNEL, (p) => outcomes.push(p));
		await runPostTurnRecallAndMemoryGate(
			pi,
			makeCtx(),
			{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", memoryWriteGate: false } },
			{
				rerankTraceId: "rr-1",
				injectedCandidates: [
					{ id: "des", path: "qc.md", summary: "short", source: "vault" },
					{ id: "deseq2", path: "notes/rna-qc.md", summary: "rna qc", source: "vault" },
				],
				rerankCandidateSlots: { c0: "qc.md", c1: "notes/rna-qc.md" },
				userPrompt: "check rna qc",
			},
			[{ role: "assistant", content: "According to notes/rna-qc.md and deseq2-v2, filter low counts." }],
		);
		expect(outcomes).toEqual([expect.objectContaining({ citedCandidates: ["notes/rna-qc.md"] })]);
		const samples = parseCalibrationFile(CALIBRATION_EDGE_JSONL);
		expect(samples).toHaveLength(2);
		expect(samples[0]?.expected).toEqual({ worthMemory: false, worthVault: false });
		expect(samples[1]?.expected).toEqual({ c0: false, c1: true });
	});
});

describe("T864 audit: standalone native Pi mode", () => {
	it("runs silently with zero host listeners", async () => {
		const { pi } = makeBus();
		const seen: Array<Record<string, string>> = [];
		const ok = { value: false, confidence: 0.9 };
		const classifier = vi.fn(
			async (state: Readonly<Record<string, string>>, q: Readonly<Record<string, unknown>>) => {
				if (q.needVault) {
					seen.push({ ...state });
					return { needVault: ok, needSessionRecall: ok, needTemporal: ok };
				}
				return { worthMemory: { value: true, confidence: 0.9 }, worthVault: ok };
			},
		);
		const cfg = { threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest" } };
		const pre = await runPreTurnRecall(pi, makeCtx(), cfg, "Quick question", [], [], classifier);
		expect(seen[0]?.hasVault).toBe("false");
		const msgs = [{ role: "assistant", content: "Done." }];
		await expect(
			runPostTurnRecallAndMemoryGate(pi, makeCtx(), cfg, pre.trace, msgs, classifier),
		).resolves.toBeUndefined();
	});
});
