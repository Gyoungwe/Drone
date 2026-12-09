import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { channelOf } from "./define";
import { QuotaContract } from "./quota";

describe("QuotaContract", () => {
	it("defines quota:getSubscriptionQuota channel and validates args", () => {
		expect(channelOf(QuotaContract, "getSubscriptionQuota")).toBe("quota:getSubscriptionQuota");
		const args = QuotaContract.methods.getSubscriptionQuota.args;
		expect(Check(args, [])).toBe(true);
		expect(Check(args, [undefined])).toBe(true);
		expect(Check(args, [{}])).toBe(true);
		expect(Check(args, [{ force: true }])).toBe(true);
		expect(Check(args, [{ force: "yes" }])).toBe(false);
		expect(Check(args, [{ extra: 1 }])).toBe(false);
	});

	it("validates SubscriptionQuotaSnapshot result shape", () => {
		const result = QuotaContract.methods.getSubscriptionQuota.result;
		expect(Check(result, { providers: [] })).toBe(true);
		expect(
			Check(result, {
				providers: [
					{
						providerId: "antigravity-acp",
						label: "Antigravity",
						fetchedAt: 1733740000000,
						stale: false,
						groups: [
							{
								name: "Gemini Models",
								buckets: [
									{
										id: "gemini-5h",
										window: "5h",
										label: "5h",
										usedPercent: 6,
										remainingPercent: 94,
										resetAt: "2026-12-09T13:12:13Z",
									},
								],
							},
						],
					},
				],
			}),
		).toBe(true);
		expect(
			Check(result, {
				providers: [
					{
						providerId: "antigravity-acp",
						label: "Antigravity",
						fetchedAt: 1733740000000,
						groups: [
							{
								name: "Gemini Models",
								buckets: [
									{
										id: "gemini-5h",
										window: "5h",
										label: "5h",
										usedPercent: 105,
										remainingPercent: 0,
									},
								],
							},
						],
					},
				],
			}),
		).toBe(false);
	});
});
