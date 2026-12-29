import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	createFastModelGuidanceTracker,
	FAST_MODEL_GUIDANCE_ENTRY,
	type FastModelGuidancePayload,
	isFastHighCacheModel,
} from "./fast-model-guidance.ts";
import { registerThinkingAndModelGuidance } from "./thinking-policy-hook.ts";

const SLOW_NEON_SAMPLE = {
	provider: "google-ai-ultra",
	modelId: "gemini-4-neon",
	isToolTurn: true,
	inputTokens: 120_000,
	cacheReadTokens: 0,
	prePlusTtftMs: 25_000,
};

describe("P1-2: fast-model guidance trigger & cooldown", () => {
	it("never fires on fast high-cache models like deepseek-flash with 98% cache hits", () => {
		expect(isFastHighCacheModel("deepseek-flash")).toBe(true);
		expect(isFastHighCacheModel("gemini-helium")).toBe(true);
		expect(isFastHighCacheModel("gemini-3.5-flash-lite")).toBe(true);
		expect(isFastHighCacheModel("gemini-4-neon")).toBe(false);

		const tracker = createFastModelGuidanceTracker();
		for (let i = 0; i < 10; i += 1) {
			expect(
				tracker.observe({
					provider: "deepseek",
					modelId: "deepseek-flash",
					isToolTurn: true,
					inputTokens: 3_000,
					cacheReadTokens: 155_000,
					prePlusTtftMs: 1_800,
					timestamp: 1000 + i,
				}),
			).toBeUndefined();
		}
	});

	it("fires on >=4 consecutive slow/low-cache tool turns on gemini-4-neon and enforces cooldown", () => {
		const tracker = createFastModelGuidanceTracker({ cooldownTurns: 5 });
		for (let i = 0; i < 3; i += 1) {
			expect(
				tracker.observe({ ...SLOW_NEON_SAMPLE, cacheReadTokens: 10_000, timestamp: 10_000 + i }),
			).toBeUndefined();
		}
		const hit = tracker.observe({ ...SLOW_NEON_SAMPLE, timestamp: 20_000 });
		expect(hit).toMatchObject({
			version: 1,
			currentProvider: "google-ai-ultra",
			currentModelId: "gemini-4-neon",
			consecutiveToolTurns: 4,
			triggers: ["low_cache_hit", "high_latency"],
		});
		expect(hit?.observedCacheHitRatio).toBeLessThan(0.4);
		expect(hit?.avgPrePlusTtftMs).toBeGreaterThan(15_000);
		expect(hit?.recommendedModels.map((m) => m.modelId)).toEqual([
			"deepseek-flash",
			"gemini-helium",
			"gemini-3.5-flash-lite",
		]);

		for (let i = 0; i < 4; i += 1) {
			expect(tracker.observe({ ...SLOW_NEON_SAMPLE, prePlusTtftMs: 30_000 })).toBeUndefined();
		}
		const secondHit = tracker.observe({ ...SLOW_NEON_SAMPLE, prePlusTtftMs: 30_000 });
		expect(secondHit?.consecutiveToolTurns).toBe(9);
	});
});

describe("P1-2: streak reset & Pi hook metadata emission", () => {
	it("resets streak on non-tool turns and stays silent on fast high-cache reasoning turns", () => {
		const tracker = createFastModelGuidanceTracker();
		for (let i = 0; i < 3; i += 1) tracker.observe(SLOW_NEON_SAMPLE);
		expect(tracker.observe({ ...SLOW_NEON_SAMPLE, isToolTurn: false })).toBeUndefined();
		for (let i = 0; i < 3; i += 1) expect(tracker.observe(SLOW_NEON_SAMPLE)).toBeUndefined();

		tracker.reset();
		for (let i = 0; i < 6; i += 1) {
			expect(
				tracker.observe({
					provider: "anthropic",
					modelId: "claude-sonnet-4",
					isToolTurn: true,
					inputTokens: 10_000,
					cacheReadTokens: 150_000,
					prePlusTtftMs: 4_000,
				}),
			).toBeUndefined();
		}
	});

	it("appends FAST_MODEL_GUIDANCE_ENTRY and invokes onFastModelGuidance with zero prompt mutation", () => {
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const appended: Array<{ type: string; data: unknown }> = [];
		const events: FastModelGuidancePayload[] = [];
		const bus = createEventBus();

		let clock = 1_000;
		const pi = {
			events: bus,
			on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
				handlers.set(event, fn);
				return () => undefined;
			},
			appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
			getThinkingLevel: () => "high",
		} as unknown as ExtensionAPI;
		const ctx = {
			model: {
				provider: "google-ai-ultra",
				id: "gemini-4-neon",
				api: "google-interactions",
				contextWindow: 1_048_576,
			},
		} as unknown as ExtensionContext;

		registerThinkingAndModelGuidance(pi, {
			now: () => clock,
			onFastModelGuidance: (payload) => events.push(payload),
		});
		handlers.get("session_start")?.({}, ctx);

		for (let i = 0; i < 4; i += 1) {
			handlers.get("turn_start")?.({ type: "turn_start", turnIndex: i, timestamp: clock }, ctx);
			clock += 17_000;
			handlers.get("message_start")?.({ type: "message_start", message: { role: "assistant" } }, ctx);
			clock += 8_000;
			handlers.get("message_update")?.({ type: "message_update" }, ctx);
			handlers.get("turn_end")?.(
				{
					type: "turn_end",
					turnIndex: i,
					message: { role: "assistant", usage: { input: 150_000, cacheRead: 0, cacheWrite: 0 } },
					toolResults: [{ toolName: "bash", isError: false }],
					outcome: "completed",
				},
				ctx,
			);
			clock += 1_000;
		}

		expect(events).toHaveLength(1);
		expect(events[0]?.avgPrePlusTtftMs).toBe(25_000);
		expect(events[0]?.observedCacheHitRatio).toBe(0);
		expect(events[0]?.recommendedModels.some((m) => m.modelId === "deepseek-flash")).toBe(true);
		expect(appended.some((e) => e.type === FAST_MODEL_GUIDANCE_ENTRY)).toBe(true);
		expect(handlers.has("context")).toBe(false);
	});
});

describe("P1-2: invalid option sanitization & empty catalog", () => {
	it("sanitizes NaN/non-positive options and stays silent when no alternative candidate exists", () => {
		const tracker = createFastModelGuidanceTracker({
			minConsecutiveToolTurns: Number.NaN,
			lowCacheHitRatio: Number.NaN,
			highLatencyMs: -1,
			cooldownTurns: Number.POSITIVE_INFINITY,
		});
		// Must still honor default minTurns=4 instead of firing on turn 1
		for (let i = 0; i < 3; i += 1) {
			expect(tracker.observe({ ...SLOW_NEON_SAMPLE, timestamp: 100 + i })).toBeUndefined();
		}
		expect(tracker.observe({ ...SLOW_NEON_SAMPLE, timestamp: 200 })).toBeDefined();
		// Cooldown must still suppress immediate next turn
		expect(tracker.observe({ ...SLOW_NEON_SAMPLE, timestamp: 300 })).toBeUndefined();

		const emptyCatalogTracker = createFastModelGuidanceTracker({ recommendedModels: [] });
		for (let i = 0; i < 5; i += 1) {
			expect(emptyCatalogTracker.observe({ ...SLOW_NEON_SAMPLE, timestamp: 400 + i })).toBeUndefined();
		}
	});
});
