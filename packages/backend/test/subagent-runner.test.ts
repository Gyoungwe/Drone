import { describe, expect, it } from "vitest";
import { buildChildUsageRecord } from "../src/tools/subagent/runner";

describe("subagent runner UsageRecord helper", () => {
	it("builds a Pi 1.8 UsageRecord when child session has tokens and an active model", () => {
		const record = buildChildUsageRecord(
			{
				tokens: { input: 120, output: 45, cacheRead: 30, cacheWrite: 10, total: 205 },
				cost: 0.0042,
			},
			{ provider: "antigravity-acp", id: "gemini-4-neon" },
		);

		expect(record).toEqual({
			provider: "antigravity-acp",
			model: "gemini-4-neon",
			usage: {
				input: 120,
				output: 45,
				cacheRead: 30,
				cacheWrite: 10,
				totalTokens: 205,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0042 },
			},
		});
	});

	it("returns undefined when total tokens are zero or model is unavailable", () => {
		expect(
			buildChildUsageRecord(
				{ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 },
				{ provider: "openai", id: "gpt-5" },
			),
		).toBeUndefined();
		expect(
			buildChildUsageRecord(
				{ tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0.001 },
				undefined,
			),
		).toBeUndefined();
	});
});
