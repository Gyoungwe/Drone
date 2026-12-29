import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_EVAP_CONFIG, type EvapConfig, evapConfigFile } from "@gyoungwe/drone-contracts";
import { describe, expect, it, vi } from "vitest";
import { registerCompactionGuard } from "../compaction/guard.ts";
import { readCompactionMaxTriggerTokens } from "../evaporation/config.ts";
import { registerEvapExtension } from "../evaporation/extension.ts";
import { registerTurnContext, TURN_CONTEXT_CUSTOM_TYPE } from "../turn-context/index.ts";
import {
	getBudgetCoordinator,
	mergeBudgetMaxTrigger,
	resolveCoordinatedThresholds,
	sampleContextBudget,
} from "./sampler.ts";

function makeMockCtx(opts: {
	contextWindow?: number;
	tokens?: number | null;
	sessionId?: string;
	modelId?: string;
	compact?: ExtensionContext["compact"];
	throwUsage?: boolean;
}): ExtensionContext {
	const contextWindow = opts.contextWindow ?? 200_000;
	return {
		model: {
			provider: "anthropic",
			id: opts.modelId ?? "claude-sonnet-200k",
			contextWindow,
		},
		sessionManager: {
			getSessionId: () => opts.sessionId ?? "sess-budget-1",
			getBranch: () => [],
		},
		getContextUsage: () => {
			if (opts.throwUsage) throw new Error("usage unavailable");
			return { tokens: opts.tokens === undefined ? 100_000 : opts.tokens, contextWindow };
		},
		compact: opts.compact ?? vi.fn(),
	} as unknown as ExtensionContext;
}

function createMultiHandlerPi() {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const bus = createEventBus();
	const pi = {
		events: bus,
		on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => undefined;
		},
		appendEntry: (type: string, data: unknown) => {
			appended.push({ type, data });
		},
		getThinkingLevel: () => "medium",
	} as unknown as ExtensionAPI;

	return {
		pi,
		appended,
		emit: async (event: string, payload: unknown, ctx: ExtensionContext) => {
			const results: unknown[] = [];
			for (const fn of handlers.get(event) ?? []) {
				results.push(await fn(payload, ctx));
			}
			return results;
		},
	};
}

describe("sampleContextBudget & resolveCoordinatedThresholds", () => {
	it("prevents 200K threshold inversion in evaporation mode (60% snip -> 85% prune -> 90% compaction)", () => {
		const ctx = makeMockCtx({ contextWindow: 200_000, tokens: 165_000 });
		const snapshot = sampleContextBudget(ctx, {
			mode: "evaporation",
			evapBudgetTokens: DEFAULT_EVAP_CONFIG.budgetTokens,
		});
		expect(snapshot.rawContextWindow).toBe(200_000);
		expect(snapshot.effectiveWindowTokens).toBe(200_000);
		expect(snapshot.effectiveUsageTokens).toBe(165_000);
		expect(snapshot.usageRatio).toBeCloseTo(0.825);

		const thresholds = resolveCoordinatedThresholds(snapshot, DEFAULT_EVAP_CONFIG);
		expect(thresholds.valid).toBe(true);
		expect(thresholds.snipPct).toBe(60);
		expect(thresholds.prunePct).toBe(85);
		expect(thresholds.compactionTriggerTokens).toBe(180_000);
		expect(thresholds.reserveTokens).toBe(20_000);
		expect(thresholds.compactionTriggerTokens).toBeGreaterThan(
			(snapshot.effectiveWindowTokens * thresholds.prunePct) / 100,
		);
	});

	it("uses full 1M context window by default and honors explicit user soft cap when configured", () => {
		const ctx = makeMockCtx({ contextWindow: 1_000_000, tokens: 230_000, modelId: "claude-1m" });
		const defaultEvap = sampleContextBudget(ctx, {
			mode: "evaporation",
			evapBudgetTokens: DEFAULT_EVAP_CONFIG.budgetTokens,
			budget: { env: {} },
		});
		expect(defaultEvap.rawContextWindow).toBe(1_000_000);
		expect(defaultEvap.softCapApplied).toBe(false);
		expect(defaultEvap.effectiveWindowTokens).toBe(1_000_000);
		expect(defaultEvap.effectiveBudget).toBe(1_000_000);
		expect(defaultEvap.triggerTokens).toBe(934_464);
		expect(defaultEvap.warningLevel).toBe("normal");

		const cappedEvap = sampleContextBudget(ctx, {
			mode: "evaporation",
			evapBudgetTokens: DEFAULT_EVAP_CONFIG.budgetTokens,
			budget: { maxTriggerTokens: 240_000, env: {} },
		});
		expect(cappedEvap.softCapApplied).toBe(true);
		expect(cappedEvap.effectiveWindowTokens).toBe(240_000);
		expect(cappedEvap.usageRatio).toBeCloseTo(230_000 / 240_000);
		expect(cappedEvap.warningLevel).toBe("warn");
		const evapThresholds = resolveCoordinatedThresholds(cappedEvap, DEFAULT_EVAP_CONFIG, {
			maxTriggerTokens: 240_000,
			env: {},
		});
		expect(evapThresholds.softCapApplied).toBe(true);
		expect(evapThresholds.compactionTriggerTokens).toBe(240_000);
		expect(evapThresholds.reserveTokens).toBe(760_000);
	});
});

describe("sampleContextBudget off-mode & savings deduction", () => {
	it("keeps default 80% compaction behavior on 200K when mode is off and handles invalid windows safely", () => {
		const off200k = sampleContextBudget(makeMockCtx({ contextWindow: 200_000, tokens: 160_000 }), {
			mode: "off",
		});
		const offThresholds = resolveCoordinatedThresholds(off200k, DEFAULT_EVAP_CONFIG);
		expect(offThresholds.compactionTriggerTokens).toBe(160_000);
		expect(offThresholds.reserveTokens).toBe(40_000);

		const badSnap = sampleContextBudget(makeMockCtx({ contextWindow: 0, tokens: 10_000, throwUsage: true }), {
			mode: "evaporation",
		});
		expect(badSnap.usageTokens).toBeNull();
		expect(badSnap.effectiveUsageTokens).toBeNull();
		expect(badSnap.effectiveWindowTokens).toBe(0);
		const badThresholds = resolveCoordinatedThresholds(badSnap, DEFAULT_EVAP_CONFIG);
		expect(badThresholds.valid).toBe(false);
		expect(badThresholds.compactionTriggerTokens).toBe(Number.POSITIVE_INFINITY);
	});

	it("deducts recent evaporation savings from effectiveUsageTokens without going negative", () => {
		const ctx = makeMockCtx({ contextWindow: 200_000, tokens: 185_000 });
		const snap = sampleContextBudget(ctx, {
			mode: "evaporation",
			evapBudgetTokens: 262_144,
			recentEvapSavedTokens: 20_000,
		});
		expect(snap.usageTokens).toBe(185_000);
		expect(snap.effectiveUsageTokens).toBe(165_000);
		expect(snap.usageRatio).toBeCloseTo(0.825);

		const clamped = sampleContextBudget(makeMockCtx({ contextWindow: 200_000, tokens: 5_000 }), {
			mode: "evaporation",
			recentEvapSavedTokens: 20_000,
		});
		expect(clamped.effectiveUsageTokens).toBe(0);
	});
});

describe("SharedBudgetCoordinator cross-module coordination (evaporation + compaction)", () => {
	it("delays 200K compaction past prune and deducts evaporation savings on agent_settled", async () => {
		const host = createMultiHandlerPi();
		const compactSpy = vi.fn();
		const evapCfg: EvapConfig = {
			...DEFAULT_EVAP_CONFIG,
			tiers: { snip: 60, prune: 85, summarize: 95 },
			budgetTokens: 262_144,
			protectionTokens: 200,
			headTailThreshold: 100,
		};
		registerCompactionGuard(host.pi, { now: () => 1000 });
		registerEvapExtension(host.pi, { isEnabled: () => true, getConfig: () => evapCfg });

		const ctx80 = makeMockCtx({ contextWindow: 200_000, tokens: 162_000, compact: compactSpy });
		await host.emit("session_start", {}, ctx80);
		// 81% (162K) used to prematurely trigger 80% compaction before 85% prune — now deferred to 90% (180K)
		await host.emit("agent_start", {}, ctx80);
		await host.emit("agent_settled", { aborted: false }, ctx80);
		expect(compactSpy).toHaveBeenCalledTimes(0);

		// At 91% (182K), evaporation prunes and records savings -> compaction deducts savings and skips!
		const bigRead = Array.from({ length: 400 }, (_, i) => `row-${i}: ${"x".repeat(80)}`).join("\n");
		const ctx91 = makeMockCtx({ contextWindow: 200_000, tokens: 182_000, compact: compactSpy });
		await host.emit("agent_start", {}, ctx91);
		await host.emit(
			"context",
			{
				messages: [
					{
						role: "toolResult",
						toolCallId: "tc-big",
						toolName: "read",
						content: [{ type: "text", text: bigRead }],
					},
					{ role: "user", content: "keep ".repeat(400) },
				],
			},
			ctx91,
		);
		const recorded = getBudgetCoordinator(host.pi).peekEvapSavings("sess-budget-1");
		expect(recorded?.savedEstTokens).toBeGreaterThan(2_000);

		await host.emit("agent_settled", { aborted: false }, ctx91);
		expect(compactSpy).toHaveBeenCalledTimes(0);
		// Savings were consumed (one-shot), so next settled turn still at 91% without new evaporation triggers compaction
		expect(getBudgetCoordinator(host.pi).peekEvapSavings("sess-budget-1")).toBeUndefined();

		await host.emit("agent_start", {}, ctx91);
		await host.emit("agent_settled", { aborted: false }, ctx91);
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});
});

describe("SharedBudgetCoordinator cross-module coordination (turn-context & isolation)", () => {
	it("shares 1M effectiveWindowTokens with turn-context (full by default, live toggleable soft cap) and cleans up on session_shutdown", async () => {
		let userCap: number | null = null;
		const host = createMultiHandlerPi();
		registerTurnContext(host.pi, {
			now: () => new Date("2026-12-15T08:00:00Z"),
			timeZone: () => "UTC",
			getMaxTriggerTokens: () => userCap,
		});
		registerEvapExtension(host.pi, {
			isEnabled: () => true,
			getConfig: () => DEFAULT_EVAP_CONFIG,
			getMaxTriggerTokens: () => userCap,
		});

		const ctx1m = makeMockCtx({
			contextWindow: 1_000_000,
			tokens: 100_000,
			sessionId: "sess-1m",
			modelId: "claude-1m",
		});
		await host.emit("session_start", {}, ctx1m);

		const readNote = async () => {
			const results = await host.emit("context", { messages: [] }, ctx1m);
			const turnRes = results.find((r): r is { messages: Array<{ customType?: string; content?: string }> } =>
				Boolean(r && typeof r === "object" && "messages" in r),
			);
			return turnRes?.messages.find((m) => m.customType === TURN_CONTEXT_CUSTOM_TYPE)?.content ?? "";
		};

		const defaultNote = await readNote();
		expect(defaultNote).toContain("of 1000000 tokens");
		expect(defaultNote).not.toContain("soft cap of");

		userCap = 240_000;
		const cappedNote = await readNote();
		expect(cappedNote).toContain("of 240000 tokens");
		expect(cappedNote).toContain("soft cap of 1000000");

		userCap = null;
		const restoredNote = await readNote();
		expect(restoredNote).toContain("of 1000000 tokens");
		expect(restoredNote).not.toContain("soft cap of");

		getBudgetCoordinator(host.pi).recordEvapBatch("sess-1m", 10_000, 1);
		await host.emit("session_shutdown", {}, ctx1m);
		expect(getBudgetCoordinator(host.pi).getEvapSession("sess-1m")).toBeUndefined();
		expect(getBudgetCoordinator(host.pi).peekEvapSavings("sess-1m")).toBeUndefined();
	});

	it("isolates coordinator state per ExtensionAPI instance via WeakMap", () => {
		const piA = {};
		const piB = {};
		getBudgetCoordinator(piA).recordEvapBatch("same-sess", 12_345, 2);
		expect(getBudgetCoordinator(piB).peekEvapSavings("same-sess")).toBeUndefined();
		expect(getBudgetCoordinator(piA).consumeEvapSavings("same-sess")).toEqual({
			savedEstTokens: 12_345,
			tier: 2,
		});
		expect(getBudgetCoordinator(piA).consumeEvapSavings("same-sess")).toBeUndefined();
	});
});

describe("Item #713: fail-safe compactionMaxTriggerTokens read & merge", () => {
	it("returns null for missing/corrupted/non-object/dirty evaporation.json and catches throwing getter", () => {
		const dir = mkdtempSync(join(tmpdir(), "sampler-evap-cap-"));
		try {
			expect(readCompactionMaxTriggerTokens(dir)).toBeNull();
			const file = evapConfigFile(dir);
			mkdirSync(join(dir, "drone"), { recursive: true });
			for (const raw of [
				"{",
				"[]",
				"null",
				"123",
				'"text"',
				JSON.stringify({ compactionMaxTriggerTokens: "240000" }),
				JSON.stringify({ compactionMaxTriggerTokens: -5 }),
				JSON.stringify({ compactionMaxTriggerTokens: 10_000 }),
				JSON.stringify({ compactionMaxTriggerTokens: 240_000.5 }),
				JSON.stringify({ compactionMaxTriggerTokens: true }),
			]) {
				writeFileSync(file, raw, "utf8");
				expect(readCompactionMaxTriggerTokens(dir)).toBeNull();
			}
			writeFileSync(file, JSON.stringify({ compactionMaxTriggerTokens: 320_000 }), "utf8");
			expect(readCompactionMaxTriggerTokens(dir)).toBe(320_000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		const base = { env: {} };
		expect(
			mergeBudgetMaxTrigger(base, () => {
				throw new Error("boom");
			}),
		).toBe(base);
	});
});
