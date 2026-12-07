import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DECISION_CORPUS_CHANNEL,
	type DecisionCorpusEvent,
	runPostTurnRecallAndMemoryGate,
	runPreTurnRecall,
} from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCalibrationFile } from "../src/decisions/calibration";
import { CORPUS_DIR_NAME, parseCorpusJsonl } from "../src/decisions/corpus-store";
import { createDecisionPoint, type DecisionPoint } from "../src/decisions/decision-point";
import { createTeacherRunner } from "../src/decisions/teacher-runner-factory";
import { attachHarnessDecisionBridge, MemoryProposalQueue } from "../src/extensions/harness-decision-bridge";
import type { EventBus, ModelRuntime } from "../src/session-engine/sdk";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-t864-live-wiring-"));
	dirs.push(dir);
	return dir;
}

function makeEventBusAndPi() {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const entries: Array<{ type: string; data: unknown }> = [];
	const bus: EventBus = {
		on: (channel: string, fn: (payload: unknown) => void) => {
			const set = listeners.get(channel) ?? new Set();
			set.add(fn);
			listeners.set(channel, set);
			return () => {
				set.delete(fn);
			};
		},
		emit: (channel: string, payload: unknown) => {
			for (const fn of [...(listeners.get(channel) ?? [])]) fn(payload);
		},
	};
	const pi = {
		events: bus,
		appendEntry: (type: string, data: unknown) => {
			entries.push({ type, data });
		},
	} as unknown as ExtensionAPI;
	return { bus, pi, entries };
}

function makeCtx(cwd = "/work/rna-seq-study"): ExtensionContext {
	return {
		cwd,
		modelRegistry: {
			findOfType: () => undefined,
			getApiKeyForProvider: async () => undefined,
			classify: vi.fn(),
		},
	} as unknown as ExtensionContext;
}

const flushAsync = (ms = 80): Promise<void> => new Promise((r) => setTimeout(r, ms));
const MOCK_TEACHER_JSON = JSON.stringify({
	expected: {
		needVault: true,
		needSessionRecall: false,
		needTemporal: false,
		worthMemory: true,
		worthVault: false,
		route: "analysis/differential-expression",
		c0: true,
		c1: false,
	},
	rationale: "Verified against domain request",
});

function makeClosedApiTeacherRunner() {
	const activeModel = { provider: "anthropic", id: "claude-sonnet-4" };
	const completeSimple = vi.fn(async (_model: unknown, _input: unknown, opts: { maxTokens?: number }) => {
		expect(opts.maxTokens).toBeLessThanOrEqual(128);
		return { stopReason: "stop", content: [{ type: "text", text: MOCK_TEACHER_JSON }] };
	});
	const fakeRuntime = {
		getModel: vi.fn(),
		completeSimple: completeSimple as unknown as ModelRuntime["completeSimple"],
	};
	return createTeacherRunner({
		getActiveModel: () => activeModel as Parameters<ModelRuntime["completeSimple"]>[0],
		getModelRuntime: async () => fakeRuntime,
		timeoutMs: 2_000,
	});
}

function makeMockKnowledge() {
	return {
		query: vi.fn(async (query: string) => {
			if (query === "binding") return { state: "bound", vaultRoot: "/vault/bio" };
			if (query === "search") {
				return {
					hits: [
						{
							id: "v-deseq2",
							path: "protocols/deseq2.md",
							title: "DESeq2 Protocol",
							snippet: `Use padj < 0.05 and lfc > 1. ${"X".repeat(300)}`,
						},
						{
							id: "v-batch",
							path: "protocols/batch.md",
							title: "Batch Correction",
							snippet: "Apply ComBat-seq for batch effects.",
						},
					],
				};
			}
			return {};
		}),
	};
}

function makeTurnClassifier(seenGateStates: Array<Record<string, string>>) {
	return vi.fn(
		async (
			state: Readonly<Record<string, string>>,
			questions: Readonly<Record<string, unknown>>,
		): Promise<Record<string, { value: boolean; confidence: number }>> => {
			if (questions.needVault) {
				seenGateStates.push({ ...state });
				return {
					needVault: { value: true, confidence: 0.91 },
					needSessionRecall: { value: false, confidence: 0.88 },
					needTemporal: { value: false, confidence: 0.92 },
				};
			}
			if (questions.c0) {
				return { c0: { value: true, confidence: 0.92 }, c1: { value: false, confidence: 0.52 } };
			}
			return {
				worthMemory: { value: true, confidence: 0.89 },
				worthVault: { value: false, confidence: 0.93 },
			};
		},
	);
}

async function runLiveTurnAndRecordOutcomes(
	bus: EventBus,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	point: DecisionPoint,
	proposalQueue: MemoryProposalQueue,
	notices: string[],
): Promise<void> {
	const seenGateStates: Array<Record<string, string>> = [];
	const classifier = makeTurnClassifier(seenGateStates);
	const pre = await runPreTurnRecall(
		pi,
		ctx,
		{
			threshold: 0.6,
			jev: { provider: "typesafe", model: "jev-latest", recallGate: true, recallRerank: true },
		},
		"How should we set DESeq2 padj threshold?",
		["genomics"],
		[],
		classifier,
	);
	expect(seenGateStates[0]?.hasVault).toBe("true");
	expect(pre.trace.injectedCandidates.map((c) => c.path)).toEqual([
		"protocols/deseq2.md",
		"protocols/batch.md",
	]);
	expect(pre.trace.injectedCandidates[0]?.summary.length ?? 0).toBeLessThanOrEqual(200);
	expect(pre.trace.rerankCandidateSlots).toEqual({ c0: "protocols/deseq2.md", c1: "protocols/batch.md" });

	const dispatchTraceId = "trace-bot-dispatch-1";
	bus.emit(DECISION_CORPUS_CHANNEL, {
		v: 1,
		traceId: dispatchTraceId,
		question: "bot-dispatch.v1",
		input: {
			request: "Run DESeq2 differential expression on counts.tsv",
			candidates: "analysis/differential-expression, literature/literature-quick-check",
		},
		jev: {
			model: "typesafe/jev-latest",
			source: "model",
			verdicts: { route: ["analysis/differential-expression", 0.91] },
		},
		rawMinConfidence: 0.91,
	} satisfies DecisionCorpusEvent);

	await runPostTurnRecallAndMemoryGate(
		pi,
		ctx,
		{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest", memoryWriteGate: true } },
		pre.trace,
		[
			{ role: "toolResult", toolName: "knowledge_search", content: "ok" },
			{ role: "assistant", content: "According to protocols/deseq2.md, use padj < 0.05." },
		],
		classifier,
	);
	await flushAsync(100);
	const pending = proposalQueue.list();
	expect(pending).toHaveLength(1);
	expect(notices).toHaveLength(1);
	expect(
		await point.recordOutcome("memory-write-gate.v1", pending[0]?.traceId ?? "", { userAction: "accepted" }),
	).toBe(true);
	expect(
		await point.recordOutcome("bot-dispatch.v1", dispatchTraceId, {
			userAction: "overridden",
			targetRoute: "literature/literature-quick-check",
		}),
	).toBe(true);
	await flushAsync(60);
}

async function assertPersistedCorpusAndCalibration(agentDir: string, point: DecisionPoint): Promise<void> {
	const corpusDir = join(agentDir, "drone", CORPUS_DIR_NAME);
	const questions = [
		"recall-gate.v1",
		"recall-rerank.v1",
		"memory-write-gate.v1",
		"bot-dispatch.v1",
	] as const;
	if (process.platform !== "win32") expect(statSync(corpusDir).mode & 0o777).toBe(0o700);
	for (const q of questions) {
		const file = join(corpusDir, `${q}.jsonl`);
		if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(parseCorpusJsonl(readFileSync(file, "utf8")).length).toBeGreaterThan(0);
	}
	expect(await point.getCorpusStats()).toMatchObject({ total: 4, withTeacher: 4, withOutcome: 4 });
	const rerankRows = parseCorpusJsonl(readFileSync(join(corpusDir, "recall-rerank.v1.jsonl"), "utf8"));
	expect(rerankRows[0]?.teacher).toMatchObject({
		trigger: "gray-zone",
		licenseTier: "closed-api",
		model: "anthropic/claude-sonnet-4",
	});
	const gateRows = parseCorpusJsonl(readFileSync(join(corpusDir, "recall-gate.v1.jsonl"), "utf8"));
	expect(gateRows[0]?.teacher).toMatchObject({ trigger: "shadow-10pct", licenseTier: "closed-api" });

	const cleanPath = join(agentDir, "clean-open.jsonl");
	expect((await point.exportCorpus("clean-open", cleanPath)).count).toBe(4);
	const cleanRaw = readFileSync(cleanPath, "utf8");
	expect(parseCorpusJsonl(cleanRaw).some((e) => e.teacher !== null)).toBe(false);

	const calSamples = parseCalibrationFile(cleanRaw);
	expect(calSamples).toHaveLength(4);
	const byQ = Object.fromEntries(calSamples.map((s) => [s.question, s.expected]));
	expect(byQ["recall-gate.v1"]).toEqual({ needVault: true, needSessionRecall: false, needTemporal: false });
	expect(byQ["recall-rerank.v1"]).toEqual({ c0: true, c1: false });
	expect(byQ["memory-write-gate.v1"]).toEqual({ worthMemory: true, worthVault: false });
	expect(byQ["bot-dispatch.v1"]).toEqual({ route: "literature/literature-quick-check" });
}

function outcomeRow(
	traceId: string,
	question: string,
	input: Record<string, unknown>,
	verdicts: Record<string, unknown>,
	outcome: Record<string, unknown>,
) {
	return {
		v: 1,
		traceId,
		t: "2026-12-07T00:00:00.000Z",
		question,
		input,
		jev: { model: "jev-1.14.0", source: "model", verdicts },
		teacher: null,
		outcome: { licenseTier: "user-outcome", ...outcome },
	};
}

const OUTCOME_ONLY_ROWS = [
	outcomeRow(
		"t-gate",
		"recall-gate.v1",
		{ request: "What happened last week?", projectTags: "project:lab", hasVault: true },
		{ needVault: [false, 0.9] },
		{ calledKnowledgeSearch: false, calledHarnessRecall: true, calledTemporalRecall: true },
	),
	outcomeRow(
		"t-rerank",
		"recall-rerank.v1",
		{ request: "DESeq2 cutoffs", candidates: "c0[v0]: alpha\nc1[v1]: deseq2\nc2[v2]: qc" },
		{ c0: [false, 0.9], c1: [true, 0.95] },
		{
			citedCandidates: ["notes/deseq2.md"],
			candidateSlots: { c0: "notes/alpha.md", c1: "notes/deseq2.md", c2: "notes/qc.md" },
		},
	),
	outcomeRow(
		"t-mem-reject",
		"memory-write-gate.v1",
		{ userSummary: "temp note", assistantSummary: "ok", toolsUsed: "" },
		{ worthMemory: [true, 0.85] },
		{ userAction: "rejected" },
	),
	outcomeRow(
		"t-dispatch-accept",
		"bot-dispatch.v1",
		{ request: "Check citations", candidates: "literature/literature-quick-check" },
		{ route: ["literature/literature-quick-check", 0.92] },
		{ userAction: "accepted" },
	),
	outcomeRow(
		"t-dispatch-dismiss",
		"bot-dispatch.v1",
		{ request: "Quick question", candidates: "literature/literature-quick-check" },
		{ route: ["literature/literature-quick-check", 0.8] },
		{ userAction: "dismissed" },
	),
];

describe("T864: end-to-end live wiring", () => {
	it("wires Vault coarse recall, 4 decision points, async teacher runner, outcomes, and clean-open calibration", async () => {
		const agentDir = makeAgentDir();
		const { bus, pi } = makeEventBusAndPi();
		const proposalQueue = new MemoryProposalQueue();
		const notices: string[] = [];
		const point = createDecisionPoint({
			agentDir: () => agentDir,
			teacherRunner: makeClosedApiTeacherRunner(),
			teacherRng: () => 0.02,
		});
		await point.saveSettings({ enabled: true, corpusCaptureEnabled: true });

		const detach = attachHarnessDecisionBridge(bus, "sess-1", "/work/rna-seq-study", {
			decisionModel: point,
			knowledge: makeMockKnowledge(),
			onMemoryProposal: (p) => proposalQueue.add(p),
			notifyProposal: (msg) => notices.push(msg),
			vaultTimeoutMs: 1_500,
		});
		try {
			await runLiveTurnAndRecordOutcomes(bus, pi, makeCtx(), point, proposalQueue, notices);
			await assertPersistedCorpusAndCalibration(agentDir, point);
		} finally {
			detach();
		}
	});
});

describe("T864: teacher runner fault isolation & clean-open outcome derivation", () => {
	it("absorbs missing model, runtime errors, and timeouts in createTeacherRunner without throwing", async () => {
		const noModelRunner = createTeacherRunner({
			getActiveModel: () => undefined,
			getModelRuntime: async () => ({
				getModel: () => undefined,
				completeSimple: vi.fn() as unknown as ModelRuntime["completeSimple"],
			}),
			resolveDefaultModel: () => undefined,
		});
		await expect(noModelRunner({ prompt: "test", maxTokens: 128 })).resolves.toBeUndefined();

		const failingRunner = createTeacherRunner({
			getActiveModel: () =>
				({ provider: "anthropic", id: "claude-sonnet-4" }) as Parameters<ModelRuntime["completeSimple"]>[0],
			getModelRuntime: async () => ({
				getModel: vi.fn(),
				completeSimple: vi.fn(async () => {
					throw new Error("provider 503");
				}) as unknown as ModelRuntime["completeSimple"],
			}),
			timeoutMs: 100,
		});
		await expect(failingRunner({ prompt: "test", maxTokens: 256 })).resolves.toBeUndefined();

		const slowRunner = createTeacherRunner({
			getActiveModel: () =>
				({ provider: "ollama", id: "gemma-4-12b" }) as Parameters<ModelRuntime["completeSimple"]>[0],
			getModelRuntime: async () => ({
				getModel: vi.fn(),
				completeSimple: vi.fn(
					() => new Promise(() => undefined),
				) as unknown as ModelRuntime["completeSimple"],
			}),
			timeoutMs: 40,
		});
		await expect(slowRunner({ prompt: "test", maxTokens: 64 })).resolves.toBeUndefined();
	});

	it("derives deterministic expected labels for all 4 question types from clean-open outcome-only entries", () => {
		const samples = parseCalibrationFile(OUTCOME_ONLY_ROWS.map((row) => JSON.stringify(row)).join("\n"));
		expect(samples).toHaveLength(5);
		expect(samples[0]?.expected).toEqual({ needVault: false, needSessionRecall: true, needTemporal: true });
		expect(samples[1]?.expected).toEqual({ c0: false, c1: true, c2: false });
		expect(samples[2]?.expected).toEqual({ worthMemory: false, worthVault: false });
		expect(samples[3]?.expected).toEqual({ route: "literature/literature-quick-check" });
		expect(samples[4]?.expected).toEqual({ route: "none" });
	});
});
