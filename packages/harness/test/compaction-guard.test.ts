import type {
	CompactionResult,
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeCompactEvent,
	SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	boundCompactionMessages,
	boundCompactionText,
	buildBoundedCompactionInstructions,
	COMPACTION_GUARD_ENTRY,
	type CompactionGuardEntryData,
	type CompactionMessage,
	type CompactionPreparation,
	computePercentageCompactionBudget,
	isEffectiveCompaction,
	nextBackoffTurns,
	registerCompactionGuard,
} from "../src/compaction/index.ts";

function makeTextMessage(role: "user" | "toolResult", text: string): CompactionMessage {
	if (role === "user") {
		return { role: "user", content: text, timestamp: 1 } as CompactionMessage;
	}
	return {
		role: "toolResult",
		toolCallId: "tc-1",
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 2,
	} as CompactionMessage;
}

function makePreparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	const bigMsg = makeTextMessage("user", "a".repeat(6_000));
	const bigTool = makeTextMessage("toolResult", "b".repeat(6_000));
	return {
		firstKeptEntryId: "entry-kept",
		messagesToSummarize: [bigMsg, bigTool],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		...overrides,
	};
}

function createHarnessHost() {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const pi = {
		on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
			handlers.set(event, fn);
			return () => undefined;
		},
		appendEntry: (type: string, data: unknown) => {
			appended.push({ type, data });
		},
	} as unknown as ExtensionAPI;

	return {
		pi,
		appended,
		emit: (event: string, payload: unknown, ctx: ExtensionContext) => handlers.get(event)?.(payload, ctx),
	};
}

function createMockContext(opts: {
	contextWindow?: number;
	tokens?: number | null;
	modelId?: string;
	sessionId?: string;
	compact?: ExtensionContext["compact"];
}): ExtensionContext {
	const contextWindow = opts.contextWindow ?? 128_000;
	return {
		model: {
			provider: "test",
			id: opts.modelId ?? "qwen4-128k",
			contextWindow,
		},
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: false, error: "offline" }),
		},
		sessionManager: {
			getSessionId: () => opts.sessionId ?? "sess-1",
			getBranch: () => [],
		},
		getContextUsage: () =>
			opts.tokens === undefined ? { tokens: 105_000, contextWindow } : { tokens: opts.tokens, contextWindow },
		compact: opts.compact ?? vi.fn(),
	} as unknown as ExtensionContext;
}

describe("computePercentageCompactionBudget", () => {
	it("scales reserve and trigger thresholds across 32K, 128K, 200K, and 1M windows", () => {
		const w32k = computePercentageCompactionBudget(32_768);
		expect(w32k.valid).toBe(true);
		expect(w32k.reserveTokens).toBe(8_192);
		expect(w32k.triggerTokens).toBe(24_576);

		const w128k = computePercentageCompactionBudget(128_000);
		expect(w128k.valid).toBe(true);
		expect(w128k.reserveTokens).toBe(25_600);
		expect(w128k.triggerTokens).toBe(102_400);

		const w200k = computePercentageCompactionBudget(200_000);
		expect(w200k.valid).toBe(true);
		expect(w200k.reserveTokens).toBe(40_000);
		expect(w200k.triggerTokens).toBe(160_000);

		const w1m = computePercentageCompactionBudget(1_000_000);
		expect(w1m.valid).toBe(true);
		expect(w1m.softCapApplied).toBe(true);
		expect(w1m.triggerTokens).toBe(240_000);
		expect(w1m.reserveTokens).toBe(760_000);
		expect(w1m.warnTokens).toBeLessThan(w1m.triggerTokens);
		expect(w1m.emergencyTokens).toBeGreaterThan(w1m.triggerTokens);

		const w1mGemini = computePercentageCompactionBudget(1_048_576, {
			model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
		});
		expect(w1mGemini.valid).toBe(true);
		expect(w1mGemini.softCapApplied).toBe(true);
		expect(w1mGemini.triggerTokens).toBe(240_000);
		expect(w1mGemini.triggerTokens).toBeGreaterThanOrEqual(220_000);
		expect(w1mGemini.triggerTokens).toBeLessThanOrEqual(260_000);
	});

	it("returns safe non-triggering fallback for invalid context windows", () => {
		for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
			const res = computePercentageCompactionBudget(bad);
			expect(res.valid).toBe(false);
			expect(res.triggerTokens).toBe(Number.POSITIVE_INFINITY);
		}
	});
});

describe("bounded compaction input trimming", () => {
	it("truncates oversized single text keeping head and tail lines within budget", () => {
		const lines = Array.from({ length: 400 }, (_, i) => `line-${i + 1}: ${"x".repeat(40)}`).join("\n");
		const res = boundCompactionText(lines, 1_000);
		expect(res.truncated).toBe(true);
		expect(res.text.length).toBeLessThanOrEqual(1_000);
		expect(res.text).toContain("line-1:");
		expect(res.text).toContain("line-400:");
		expect(res.text).toContain("truncated");
	});

	it("bounds per-item and total chars without mutating original messages", () => {
		const original = [
			makeTextMessage("toolResult", "old-log-".repeat(1_000)),
			makeTextMessage("toolResult", "mid-log-".repeat(1_000)),
			makeTextMessage("user", "recent-question-".repeat(200)),
		];
		const snapshot = JSON.stringify(original);
		const res = boundCompactionMessages(original, { maxItemChars: 1_500, maxTotalChars: 2_500 });
		expect(JSON.stringify(original)).toBe(snapshot);
		expect(res.boundedChars).toBeLessThanOrEqual(2_500);
		expect(res.truncatedItems + res.droppedItems).toBeGreaterThan(0);

		const note = buildBoundedCompactionInstructions("Keep genomics stats", res);
		expect(note).toContain("Keep genomics stats");
		expect(note).toContain("read_tool_output");
	});
	it("bounds multi-block messages strictly within maxItemChars and maxTotalChars", () => {
		const manyBlocks = Array.from({ length: 80 }, (_, i) => ({
			type: "text",
			text: `block-${i + 1}: ${"z".repeat(80)}`,
		}));
		const msg = {
			role: "toolResult",
			toolCallId: "tc-multi",
			toolName: "bash",
			content: manyBlocks,
			isError: false,
			timestamp: 3,
		} as unknown as CompactionMessage;
		const res = boundCompactionMessages([msg], { maxItemChars: 500, maxTotalChars: 500 });
		expect(res.boundedChars).toBeLessThanOrEqual(500);
		expect(res.truncatedItems).toBe(1);
	});
});

describe("registerCompactionGuard triggering and low-yield skip", () => {
	it("triggers ctx.compact on agent_settled (never mid-run on turn_end) and guards aborted/busy/handled runs", () => {
		const host = createHarnessHost();
		registerCompactionGuard(host.pi, { now: () => 1000 });
		const compactSpy = vi.fn();
		const ctx = createMockContext({ contextWindow: 128_000, tokens: 103_000, compact: compactSpy });
		host.emit("session_start", {}, ctx);
		host.emit("agent_start", {}, ctx);
		// Multi-turn tool loop: turn_end must NOT call ctx.compact() (which would abort the active run)
		host.emit("turn_end", {}, ctx);
		expect(compactSpy).toHaveBeenCalledTimes(0);
		// Aborted run does not trigger auto-compaction
		host.emit("agent_settled", { aborted: true }, ctx);
		expect(compactSpy).toHaveBeenCalledTimes(0);
		// Normal settled run triggers percentage-threshold compaction once
		host.emit("agent_start", {}, ctx);
		host.emit("turn_end", {}, ctx);
		host.emit("agent_settled", { aborted: false }, ctx);
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("cancels low-yield automatic compaction and records structured skip entry", async () => {
		const host = createHarnessHost();
		registerCompactionGuard(host.pi, { now: () => 2000 });
		const ctx = createMockContext({ contextWindow: 128_000, tokens: 105_000 });
		host.emit("session_start", {}, ctx);

		const smallPrep = makePreparation({
			messagesToSummarize: [makeTextMessage("user", "short")],
			tokensBefore: 105_000,
		});
		const event: SessionBeforeCompactEvent = {
			type: "session_before_compact",
			preparation: smallPrep,
			branchEntries: [],
			reason: "threshold",
			willRetry: false,
			signal: new AbortController().signal,
		};
		const result = await host.emit("session_before_compact", event, ctx);
		expect(result).toEqual({ cancel: true });

		const skip = host.appended.find((e) => e.type === COMPACTION_GUARD_ENTRY)
			?.data as CompactionGuardEntryData;
		expect(skip).toMatchObject({
			action: "skipped",
			reason: "low_yield",
			tokensBefore: 105_000,
			contextWindow: 128_000,
			backoffRemaining: 2,
			timestamp: 2000,
		});
	});
});

describe("registerCompactionGuard backoff and manual bypass", () => {
	it("applies exponential backoff (2 -> 4 -> 8) on no-progress compactions and lets manual /compact bypass and reset", async () => {
		expect(nextBackoffTurns(1)).toBe(2);
		expect(nextBackoffTurns(2)).toBe(4);
		expect(nextBackoffTurns(3)).toBe(8);
		expect(nextBackoffTurns(4)).toBe(8);
		expect(isEffectiveCompaction(100_000, 99_500)).toBe(false);
		expect(isEffectiveCompaction(100_000, 80_000)).toBe(true);

		const host = createHarnessHost();
		registerCompactionGuard(host.pi, { now: () => 3000 });
		const compactSpy = vi.fn();
		const ctx = createMockContext({ contextWindow: 128_000, tokens: 99_500, compact: compactSpy });
		host.emit("session_start", {}, ctx);

		// Auto compaction finishes with almost no reduction (100k -> 99.5k) -> triggers 2-turn backoff
		const compactEvent = {
			type: "session_compact",
			compactionEntry: {
				type: "compaction",
				id: "c1",
				parentId: null,
				timestamp: new Date().toISOString(),
				summary: "short summary",
				firstKeptEntryId: "k1",
				tokensBefore: 100_000,
			},
			fromExtension: false,
			reason: "threshold",
			willRetry: false,
		} satisfies SessionCompactEvent;
		host.emit("session_compact", compactEvent, ctx);

		const noProgress = host.appended.at(-1)?.data as CompactionGuardEntryData;
		expect(noProgress.reason).toBe("no_progress");
		expect(noProgress.backoffRemaining).toBe(2);

		// Auto compaction attempt during backoff is cancelled even after multiple turn_ends in the same run
		host.emit("agent_start", {}, ctx);
		host.emit("turn_end", {}, ctx);
		host.emit("turn_end", {}, ctx);
		const autoBefore: SessionBeforeCompactEvent = {
			type: "session_before_compact",
			preparation: makePreparation(),
			branchEntries: [],
			reason: "threshold",
			willRetry: false,
			signal: new AbortController().signal,
		};
		expect(await host.emit("session_before_compact", autoBefore, ctx)).toEqual({ cancel: true });
		const backoffEntry = host.appended.at(-1)?.data as CompactionGuardEntryData | undefined;
		expect(backoffEntry?.reason).toBe("backoff_active");
		expect(backoffEntry?.backoffRemaining).toBe(2);
		// Settling the run decrements backoff once (2 -> 1) without double-triggering ctx.compact
		host.emit("agent_settled", { aborted: false }, ctx);
		expect(compactSpy).toHaveBeenCalledTimes(0);

		// Explicit manual /compact bypasses backoff and resets it
		const manualBefore: SessionBeforeCompactEvent = {
			type: "session_before_compact",
			preparation: makePreparation(),
			branchEntries: [],
			customInstructions: "Focus on RNA-seq counts",
			reason: "manual",
			willRetry: false,
			signal: new AbortController().signal,
		};
		expect(await host.emit("session_before_compact", manualBefore, ctx)).toBeUndefined();

		// Subsequent auto compaction is no longer blocked by old backoff
		expect(await host.emit("session_before_compact", autoBefore, ctx)).toBeUndefined();
	});
});

describe("registerCompactionGuard bounded runner and resets", () => {
	it("delegates oversized preparation to runBoundedCompact and falls back cleanly when offline", async () => {
		const host = createHarnessHost();
		const customResult: CompactionResult = {
			summary: "Bounded summary",
			firstKeptEntryId: "entry-kept",
			tokensBefore: 110_000,
		};
		const runner = vi.fn(async () => customResult);
		registerCompactionGuard(host.pi, { maxItemChars: 500, maxTotalChars: 1_500, runBoundedCompact: runner });
		const ctx = createMockContext({ contextWindow: 128_000, tokens: 110_000 });
		host.emit("session_start", {}, ctx);

		const beforeEvent: SessionBeforeCompactEvent = {
			type: "session_before_compact",
			preparation: makePreparation({ tokensBefore: 110_000 }),
			branchEntries: [],
			reason: "threshold",
			willRetry: false,
			signal: new AbortController().signal,
		};
		const res = await host.emit("session_before_compact", beforeEvent, ctx);
		expect(runner).toHaveBeenCalledTimes(1);
		expect(res).toEqual({ compaction: customResult });

		// Offline default runner (no apiKey) degrades cleanly without throwing
		const offlineHost = createHarnessHost();
		registerCompactionGuard(offlineHost.pi, { maxItemChars: 500, maxTotalChars: 1_500 });
		offlineHost.emit("session_start", {}, ctx);
		const offlineRes = await offlineHost.emit("session_before_compact", beforeEvent, ctx);
		expect(offlineRes).toBeUndefined();
	});

	it("resets backoff on model switch and session_start/session_shutdown", async () => {
		const host = createHarnessHost();
		registerCompactionGuard(host.pi, { now: () => 4000 });
		const ctx1 = createMockContext({ contextWindow: 128_000, tokens: 99_500, modelId: "model-a" });
		host.emit("session_start", {}, ctx1);
		host.emit(
			"session_compact",
			{
				type: "session_compact",
				compactionEntry: {
					type: "compaction",
					id: "c1",
					parentId: null,
					timestamp: new Date().toISOString(),
					summary: "s",
					firstKeptEntryId: "k1",
					tokensBefore: 100_000,
				},
				fromExtension: false,
				reason: "threshold",
				willRetry: false,
			} satisfies SessionCompactEvent,
			ctx1,
		);

		// Switching model resets backoff
		const ctx2 = createMockContext({ contextWindow: 200_000, tokens: 99_500, modelId: "model-b" });
		host.emit("model_select", {}, ctx2);
		const autoBefore: SessionBeforeCompactEvent = {
			type: "session_before_compact",
			preparation: makePreparation(),
			branchEntries: [],
			reason: "threshold",
			willRetry: false,
			signal: new AbortController().signal,
		};
		expect(await host.emit("session_before_compact", autoBefore, ctx2)).toBeUndefined();

		// Session shutdown clears state
		host.emit("session_shutdown", {}, ctx2);
		host.emit("session_start", {}, ctx1);
		expect(await host.emit("session_before_compact", autoBefore, ctx1)).toBeUndefined();
	});
});
