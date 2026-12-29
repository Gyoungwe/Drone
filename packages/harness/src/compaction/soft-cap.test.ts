import {
	type CompactionResult,
	createEventBus,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_EVAP_CONFIG } from "@gyoungwe/drone-contracts";
import { describe, expect, it, vi } from "vitest";
import { resolveCoordinatedThresholds, sampleContextBudget } from "../context-budget/sampler.ts";
import { CONTEXT_EVICTED_EVENT, EVAP_BATCH_ENTRY, registerEvapExtension } from "../evaporation/index.ts";
import {
	COMPACTION_MAX_TRIGGER_ENV,
	type CompactionMessage,
	type CompactionPreparation,
	computePercentageCompactionBudget,
	DEFAULT_LARGE_WINDOW_THRESHOLD,
	DEFAULT_MAX_TRIGGER_TOKENS,
	evaporateBoundaryToolResults,
	MIN_SOFT_CAP_TRIGGER_TOKENS,
	registerCompactionGuard,
} from "./index.ts";

function makeToolResult(id: string, chars: number, opts?: { toolName?: string; isError?: boolean }) {
	return {
		role: "toolResult" as const,
		toolCallId: id,
		toolName: opts?.toolName ?? "bash",
		content: [{ type: "text" as const, text: `START_${id}\n${"x".repeat(chars)}\nEND_${id}` }],
		isError: opts?.isError ?? false,
		timestamp: 100,
	};
}

function makeGeminiCtx(tokens: number, compact = vi.fn()): ExtensionContext {
	return {
		model: {
			provider: "google-ai-ultra",
			id: "gemini-4-neon",
			api: "google-interactions",
			contextWindow: 1_048_576,
		},
		sessionManager: { getSessionId: () => "sess-gemini-1m", getBranch: () => [] },
		getContextUsage: () => ({ tokens, contextWindow: 1_048_576 }),
		compact,
	} as unknown as ExtensionContext;
}

function makeMultiPi() {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const evictedEvents: unknown[] = [];
	const bus = createEventBus();
	bus.on(CONTEXT_EVICTED_EVENT, (payload) => evictedEvents.push(payload));
	const pi = {
		events: bus,
		on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => undefined;
		},
		appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
	} as unknown as ExtensionAPI;
	const emit = async (name: string, payload: unknown, ctx: ExtensionContext) => {
		const results: unknown[] = [];
		for (const fn of handlers.get(name) ?? []) results.push(await fn(payload, ctx));
		return results;
	};
	return { pi, appended, evictedEvents, emit };
}

describe("Item #713: default full-window compaction & user-configurable soft cap", () => {
	it("disables soft cap by default on 1M models and uses the full real context window", () => {
		expect(DEFAULT_LARGE_WINDOW_THRESHOLD).toBe(512_000);
		expect(DEFAULT_MAX_TRIGGER_TOKENS).toBeNull();
		const budget = computePercentageCompactionBudget(1_048_576, {
			model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
			env: {},
		});
		expect(budget.valid).toBe(true);
		expect(budget.softCapApplied).toBe(false);
		expect(budget.triggerTokens).toBe(983_040);
		expect(budget.reserveTokens).toBe(65_536);
		expect(budget.effectiveBudgetTokens).toBe(1_048_576);
		expect(budget.warnTokens).toBeLessThan(budget.triggerTokens);
		expect(budget.triggerTokens).toBeLessThan(budget.emergencyTokens);
		expect(budget.emergencyTokens).toBeLessThan(budget.contextWindow);
		expect(budget.triggerTokens + budget.reserveTokens).toBe(1_048_576);

		const claude1m = computePercentageCompactionBudget(1_000_000, { maxTriggerTokens: null, env: {} });
		expect(claude1m.softCapApplied).toBe(false);
		expect(claude1m.triggerTokens).toBe(934_464);
		expect(claude1m.effectiveBudgetTokens).toBe(1_000_000);
	});

	it("preserves exact existing thresholds on standard 128K and 200K windows", () => {
		expect(computePercentageCompactionBudget(128_000, { env: {} })).toMatchObject({
			softCapApplied: false,
			triggerTokens: 102_400,
			reserveTokens: 25_600,
			effectiveBudgetTokens: 128_000,
		});
		expect(computePercentageCompactionBudget(200_000, { env: {} })).toMatchObject({
			softCapApplied: false,
			triggerTokens: 160_000,
			reserveTokens: 40_000,
			effectiveBudgetTokens: 200_000,
		});
	});
});

describe("Item #713: explicit user/provider/env soft-cap overrides & fallback", () => {
	it("applies user-configured caps (240K/400K/120K) on any window and falls back when cap >= natural trigger", () => {
		for (const [window, cap] of [
			[1_048_576, 32_000],
			[1_048_576, 240_000],
			[1_048_576, 400_000],
			[200_000, 120_000],
			[45_000, 32_000],
		] as const) {
			const res = computePercentageCompactionBudget(window, { maxTriggerTokens: cap, env: {} });
			expect(res.softCapApplied).toBe(true);
			expect(res.triggerTokens).toBe(cap);
			expect(res.effectiveBudgetTokens).toBe(cap);
			expect(res.warnTokens).toBeLessThan(res.triggerTokens);
			expect(res.triggerTokens).toBeLessThan(res.emergencyTokens);
			expect(res.emergencyTokens).toBeLessThanOrEqual(window);
		}
		// Caps >= natural trigger (500K on 200K, 2M on 1M, 32K on 32.7K) safely fall back to real window
		for (const [window, cap, expectedTrigger] of [
			[200_000, 500_000, 160_000],
			[1_048_576, 2_000_000, 983_040],
			[32_768, 32_000, 24_576],
		] as const) {
			const aboveNatural = computePercentageCompactionBudget(window, { maxTriggerTokens: cap, env: {} });
			expect(aboveNatural).toMatchObject({
				softCapApplied: false,
				triggerTokens: expectedTrigger,
				effectiveBudgetTokens: window,
			});
			expect(aboveNatural.warnTokens).toBeLessThan(aboveNatural.triggerTokens);
			expect(aboveNatural.triggerTokens).toBeLessThan(aboveNatural.emergencyTokens);
			expect(aboveNatural.emergencyTokens).toBeLessThanOrEqual(window);
		}
	});

	it("enforces env > provider > option precedence and clamps low positive caps to 32K", () => {
		const envWins = computePercentageCompactionBudget(1_048_576, {
			model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
			providerMaxTriggerTokens: { "google-ai-ultra/gemini-4-neon": 225_000 },
			maxTriggerTokens: 300_000,
			env: { [COMPACTION_MAX_TRIGGER_ENV]: "255000" },
		});
		expect(envWins.triggerTokens).toBe(255_000);
		const providerWins = computePercentageCompactionBudget(1_048_576, {
			model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
			providerMaxTriggerTokens: { "google-ai-ultra": 250_000, "google-ai-ultra/gemini-4-neon": 225_000 },
			maxTriggerTokens: 300_000,
			env: {},
		});
		expect(providerWins.triggerTokens).toBe(225_000);
		expect(
			computePercentageCompactionBudget(1_048_576, { maxTriggerTokens: 5_000, env: {} }).triggerTokens,
		).toBe(MIN_SOFT_CAP_TRIGGER_TOKENS);
	});
});

describe("Item #713: env disable flags, adversarial inputs & invariants", () => {
	it("supports 0/off/false/none env disable and ignores invalid overrides", () => {
		for (const offVal of ["0", "off", "OFF", "false", "False", "none", " NONE "]) {
			const res = computePercentageCompactionBudget(1_048_576, {
				maxTriggerTokens: 240_000,
				providerMaxTriggerTokens: { "google-ai-ultra": 220_000 },
				model: { provider: "google-ai-ultra", modelId: "gemini-4-neon" },
				env: { [COMPACTION_MAX_TRIGGER_ENV]: offVal },
			});
			expect(res.softCapApplied).toBe(false);
			expect(res.triggerTokens).toBe(983_040);
			expect(res.effectiveBudgetTokens).toBe(1_048_576);
		}
		for (const badCap of [
			0,
			-1,
			0.5,
			240_000.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
		]) {
			const res = computePercentageCompactionBudget(1_048_576, { maxTriggerTokens: badCap, env: {} });
			expect(res.softCapApplied).toBe(false);
			expect(res.triggerTokens).toBe(983_040);
			expect(res.warnTokens).toBeLessThan(res.triggerTokens);
			expect(res.triggerTokens).toBeLessThan(res.emergencyTokens);
		}
		const badEnvs = "-100,0.5,240000.5,100000px,9007199254740992,abc,Infinity,-Infinity,NaN,1e6,,   ".split(
			",",
		);
		for (const badEnv of badEnvs) {
			const res = computePercentageCompactionBudget(1_048_576, {
				maxTriggerTokens: 300_000,
				env: { [COMPACTION_MAX_TRIGGER_ENV]: badEnv },
			});
			expect(res.softCapApplied).toBe(true);
			expect(res.triggerTokens).toBe(300_000);
		}
		expect(
			computePercentageCompactionBudget(1_048_576, {
				env: { [COMPACTION_MAX_TRIGGER_ENV]: "  240000  " },
			}).triggerTokens,
		).toBe(240_000);
	});
});

describe("Item #713: extreme window invariants", () => {
	it("enforces strict warn < trigger < emergency < contextWindow invariants on extreme bounds", () => {
		for (const b of [
			computePercentageCompactionBudget(1_048_576, { minReserveTokens: 1_048_575, env: {} }),
			computePercentageCompactionBudget(100, { triggerRatio: 0.999, env: {} }),
			computePercentageCompactionBudget(100, { minReserveTokens: 99, env: {} }),
			computePercentageCompactionBudget(4, { env: {} }),
		]) {
			expect(b.valid).toBe(true);
			expect(b.warnTokens).toBeGreaterThanOrEqual(1);
			expect(b.warnTokens).toBeLessThan(b.triggerTokens);
			expect(b.triggerTokens).toBeLessThan(b.emergencyTokens);
			expect(b.emergencyTokens).toBeLessThan(b.contextWindow);
		}
		for (const tooTiny of [1, 2, 3]) {
			expect(computePercentageCompactionBudget(tooTiny, { env: {} }).valid).toBe(false);
		}
	});
});

describe("Item #713: sampler accuracy & live soft-cap switching", () => {
	it("reports real 1M budget by default and applies explicit 240K soft cap when configured", () => {
		const defaultSnap = sampleContextBudget(makeGeminiCtx(240_000), { mode: "off", budget: { env: {} } });
		expect(defaultSnap.softCapApplied).toBe(false);
		expect(defaultSnap.effectiveBudget).toBe(1_048_576);
		expect(defaultSnap.warningLevel).toBe("normal");

		const cappedSnap = sampleContextBudget(makeGeminiCtx(240_000), {
			mode: "off",
			budget: { maxTriggerTokens: 240_000, env: {} },
		});
		expect(cappedSnap.softCapApplied).toBe(true);
		expect(cappedSnap.effectiveBudget).toBe(240_000);
		expect(cappedSnap.usageRatio).toBeCloseTo(1.0);
		expect(cappedSnap.warningLevel).toBe("compact");
		expect(
			sampleContextBudget(makeGeminiCtx(280_000), {
				mode: "off",
				budget: { maxTriggerTokens: 240_000, env: {} },
			}).warningLevel,
		).toBe("emergency");
		expect(
			resolveCoordinatedThresholds(cappedSnap, DEFAULT_EVAP_CONFIG, { maxTriggerTokens: 240_000, env: {} }),
		).toMatchObject({ compactionTriggerTokens: 240_000, softCapApplied: true });
	});

	it("switches live between null -> 240K -> null on compaction guard without restart", async () => {
		let userCap: number | null = null;
		const compact = vi.fn();
		const { pi, emit } = makeMultiPi();
		registerCompactionGuard(pi, { getMaxTriggerTokens: () => userCap, budget: { env: {} } });
		const ctx245k = makeGeminiCtx(245_000, compact);
		await emit("session_start", {}, ctx245k);
		await emit("agent_settled", { aborted: false }, ctx245k);
		expect(compact).toHaveBeenCalledTimes(0);

		userCap = 240_000;
		await emit("agent_start", {}, ctx245k);
		await emit("agent_settled", { aborted: false }, ctx245k);
		expect(compact).toHaveBeenCalledTimes(1);

		userCap = null;
		await emit("agent_start", {}, ctx245k);
		await emit("agent_settled", { aborted: false }, ctx245k);
		expect(compact).toHaveBeenCalledTimes(1);
	});
});

describe("P0-2: boundary-only stale toolResult evaporation (context hook)", () => {
	it("never mutates healthy turns on stateless 1M models and trims only at compaction boundary", async () => {
		const { pi, appended, evictedEvents, emit } = makeMultiPi();
		registerEvapExtension(pi, { isEnabled: () => false });
		const wire = [
			{ role: "user", content: "run genome scan" },
			makeToolResult("tc-old-huge", 28_000),
			makeToolResult("tc-old-error", 28_000, { isError: true }),
			makeToolResult("tc-recent-1", 28_000),
			makeToolResult("tc-recent-2", 28_000),
		];
		const wireBefore = JSON.stringify(wire);

		const healthyCtx = makeGeminiCtx(150_000);
		await emit("session_start", {}, healthyCtx);
		expect((await emit("context", { messages: wire }, healthyCtx)).every((r) => r === undefined)).toBe(true);
		expect(JSON.stringify(wire)).toBe(wireBefore);
		expect(appended).toHaveLength(0);

		const boundaryOut = await emit("context", { messages: wire }, makeGeminiCtx(990_000));
		const patched = boundaryOut.find((r) => r && typeof r === "object" && "messages" in r) as
			| { messages: Array<{ content: Array<{ text: string }> }> }
			| undefined;
		expect(patched?.messages[1]?.content[0]?.text).toContain('read_tool_output(toolCallId="tc-old-huge")');
		expect(patched?.messages[2]?.content[0]?.text).not.toContain("compaction-boundary evaporated");
		expect(patched?.messages[3]?.content[0]?.text).not.toContain("compaction-boundary evaporated");
		expect(patched?.messages[4]?.content[0]?.text).not.toContain("compaction-boundary evaporated");
		expect(JSON.stringify(wire)).toBe(wireBefore);
		expect(appended.some((e) => e.type === EVAP_BATCH_ENTRY)).toBe(true);
		expect(evictedEvents).toEqual([{ v: 1, sessionId: "sess-gemini-1m", toolCallIds: ["tc-old-huge"] }]);
	});

	it("disarms boundaryArmed on compaction failure/cancel and never bloats short toolResults", async () => {
		const { pi, emit } = makeMultiPi();
		registerEvapExtension(pi, { isEnabled: () => false });
		const wire = [
			{ role: "user", content: "status" },
			makeToolResult("tc-old-1", 28_000),
			makeToolResult("tc-rec-1", 1_000),
			makeToolResult("tc-rec-2", 1_000),
		];
		const healthyCtx = makeGeminiCtx(120_000);
		await emit("session_start", {}, healthyCtx);
		// Compaction starts then fails (or is cancelled) -> next normal run must remain untouched
		await emit("session_before_compact", {}, healthyCtx);
		await emit("session_compact_failed", {}, healthyCtx);
		expect((await emit("context", { messages: wire }, healthyCtx)).every((r) => r === undefined)).toBe(true);

		// Compaction cancelled silently without session_compact -> new agent_start also disarms
		await emit("session_before_compact", {}, healthyCtx);
		await emit("agent_start", {}, healthyCtx);
		expect((await emit("context", { messages: wire }, healthyCtx)).every((r) => r === undefined)).toBe(true);

		// Boundary evap must never expand content when headChars + tailChars >= text.length
		const medium = makeToolResult("tc-med", 1_500);
		const evap = evaporateBoundaryToolResults([medium, makeToolResult("tc-tail", 100)], {
			minToolResultChars: 512,
			keepRecentToolResults: 1,
			headChars: 2_400,
			tailChars: 1_200,
		});
		const outText = (evap.messages[0] as { content: Array<{ text: string }> }).content[0]?.text ?? "";
		expect(outText.length).toBeLessThanOrEqual(medium.content[0]?.text.length ?? 0);
	});
});

describe("P0-2: boundary-only stale toolResult evaporation (before_compact)", () => {
	it("evaporates stale oversized toolResults inside session_before_compact on 1M models", async () => {
		const direct = evaporateBoundaryToolResults(
			[makeToolResult("tc-a", 25_000), makeToolResult("tc-b", 500), makeToolResult("tc-c", 25_000)],
			{ keepRecentToolResults: 1 },
		);
		expect(direct.evictedToolCallIds).toEqual(["tc-a"]);
		expect(direct.savedEstTokens).toBeGreaterThan(4_000);

		const { pi, emit } = makeMultiPi();
		let seenPrep: CompactionPreparation | undefined;
		const runner = vi.fn(async (prep: CompactionPreparation): Promise<CompactionResult> => {
			seenPrep = prep;
			return { summary: "compacted", firstKeptEntryId: "k1", tokensBefore: 245_000 };
		});
		registerCompactionGuard(pi, { runBoundedCompact: runner, maxItemChars: 50_000, maxTotalChars: 200_000 });
		const ctx = makeGeminiCtx(245_000);
		await emit("session_start", {}, ctx);
		const beforeEvent: SessionBeforeCompactEvent = {
			type: "session_before_compact",
			preparation: {
				firstKeptEntryId: "k1",
				messagesToSummarize: [
					makeToolResult("tc-stale-1", 30_000) as unknown as CompactionMessage,
					makeToolResult("tc-tail-1", 1_000) as unknown as CompactionMessage,
					makeToolResult("tc-tail-2", 1_000) as unknown as CompactionMessage,
				],
				turnPrefixMessages: [],
				isSplitTurn: false,
				tokensBefore: 245_000,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
			},
			branchEntries: [],
			reason: "threshold",
			willRetry: false,
			signal: new AbortController().signal,
		};
		await emit("session_before_compact", beforeEvent, ctx);
		expect(runner).toHaveBeenCalledTimes(1);
		const firstMsg = seenPrep?.messagesToSummarize[0] as unknown as { content: Array<{ text: string }> };
		expect(firstMsg.content[0]?.text).toContain("compaction-boundary evaporated");
	});
});
