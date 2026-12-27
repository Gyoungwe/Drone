import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	COARSE_RECALL_COLD_START_BUDGET_MS,
	COARSE_RECALL_WARM_BUDGET_MS,
	runPreTurnRecall,
} from "./recall-hooks.ts";
import { registerMemoryRecallProvider } from "./recall-memory-provider.ts";
import { RECALL_VECTOR_EMBED_DIM, type RecallVectorEmbedder } from "./recall-vector.ts";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeUnitVec(index: number): Float32Array {
	const v = new Float32Array(RECALL_VECTOR_EMBED_DIM);
	v[index % RECALL_VECTOR_EMBED_DIM] = 1;
	return v;
}

function makePi(): ExtensionAPI {
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	return {
		events: {
			on: (ch: string, fn: (payload: unknown) => void) => {
				const list = listeners.get(ch) ?? [];
				list.push(fn);
				listeners.set(ch, list);
			},
			emit: (ch: string, payload: unknown) => {
				for (const fn of listeners.get(ch) ?? []) fn(payload);
			},
		},
	} as unknown as ExtensionAPI;
}

function makeCtx(cwd: string): ExtensionContext {
	return {
		cwd,
		isProjectTrusted: () => true,
		modelRegistry: {
			findOfType: () => undefined,
			getApiKeyForProvider: async () => undefined,
		},
		sessionManager: {
			getSessionId: () => "sess-cold-start",
			getBranch: () => [],
		},
	} as unknown as ExtensionContext;
}

describe("P3-C & P3-A: cold-start coarse recall budget and classifier-unavailable semantic passthrough", () => {
	it("allows first-turn ONNX cold-start > 700ms (up to 2000ms) and injects 384d memory when fastBrain is disabled", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "recall-hooks-cold-")));
		tempDirs.push(root);
		const projA = join(root, "projA");
		const projAMem = join(projA, ".pi", "pi-core", "memory");
		mkdirSync(projAMem, { recursive: true });
		writeFileSync(
			join(projAMem, "project_target.md"),
			"---\nname: ProjA target genome\nsavedAt: 2026-12-27T00:00:00Z\n---\nUse GRCh38-p14 reference genome for alignment.\n",
			"utf8",
		);

		const pi = makePi();
		const observedTimeouts: number[] = [];
		const slowColdEmbedder: RecallVectorEmbedder = {
			dimension: RECALL_VECTOR_EMBED_DIM,
			embedTexts: vi.fn(async (texts, opts) => {
				if (opts?.timeoutMs !== undefined) observedTimeouts.push(opts.timeoutMs);
				await new Promise((resolve) => setTimeout(resolve, 750));
				return { vectors: texts.map(() => makeUnitVec(3)), dimension: RECALL_VECTOR_EMBED_DIM };
			}),
		};
		registerMemoryRecallProvider(pi, { embedder: slowColdEmbedder });

		// First turn (empty branch) with no classifier (fastBrainEnabled: false)
		const result = await runPreTurnRecall(
			pi,
			makeCtx(projA),
			{ threshold: 0.7 },
			"What reference genome did we pick for this project?",
			[],
			[],
			undefined,
			{ embedder: slowColdEmbedder },
		);

		expect(COARSE_RECALL_COLD_START_BUDGET_MS).toBeGreaterThanOrEqual(2_000);
		expect(COARSE_RECALL_WARM_BUDGET_MS).toBeLessThanOrEqual(900);
		expect(result.degradedToLexical).toBe(false);
		expect(result.recallRerank?.keptCount).toBe(1);
		expect(result.recallRerank?.fallbackReason).toBe("classifier-unavailable-passthrough");
		expect(result.contextBlock).toContain("ProjA target genome");
		expect(result.contextBlock).toContain("GRCh38-p14");

		// Warm turn (assistant message already present in branch) tightens coarse budget <= 900ms:
		// a 1100ms provider exceeds the 900ms warm cap and is cut off instead of waiting 2000ms.
		const slowWarmEmbedder: RecallVectorEmbedder = {
			dimension: RECALL_VECTOR_EMBED_DIM,
			embedTexts: vi.fn(async (texts) => {
				await new Promise((resolve) => setTimeout(resolve, 1_100));
				return { vectors: texts.map(() => makeUnitVec(3)), dimension: RECALL_VECTOR_EMBED_DIM };
			}),
		};
		const piWarm = makePi();
		registerMemoryRecallProvider(piWarm, { embedder: slowWarmEmbedder });
		const warmStart = Date.now();
		const warmRes = await runPreTurnRecall(
			piWarm,
			makeCtx(projA),
			{ threshold: 0.7 },
			"What reference genome did we pick?",
			[],
			[{ type: "message", message: { role: "assistant" } }],
			undefined,
			{ embedder: slowWarmEmbedder },
		);
		const warmElapsed = Date.now() - warmStart;
		expect(warmElapsed).toBeLessThan(2_200);
		expect(warmRes.contextBlock).toBeUndefined();
	});
});
