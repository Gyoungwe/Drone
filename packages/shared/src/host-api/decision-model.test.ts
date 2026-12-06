import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { DecisionModelContract } from "./decision-model";
import { channelOf } from "./define";

const settings = { enabled: true };

describe("DecisionModelContract", () => {
	it("binds every method to a desktop-only decisionModel channel", () => {
		for (const [name, method] of Object.entries(DecisionModelContract.methods)) {
			expect(channelOf(DecisionModelContract, name)).toBe(`decisionModel:${name}`);
			expect(method.access).toBe("desktop");
		}
	});

	it("validates saved settings and rejects removed endpoint fields or keys", () => {
		const { args } = DecisionModelContract.methods.saveDecisionModelSettings;
		expect(Check(args, [settings])).toBe(true);
		expect(Check(args, [{ enabled: false }])).toBe(true);
		expect(Check(args, [{ ...settings, baseUrl: "https://api.typesafe.ai/v1/" }])).toBe(false);
		expect(Check(args, [{ ...settings, model: "jev-latest" }])).toBe(false);
		expect(Check(args, [{ ...settings, timeoutMs: 1500 }])).toBe(false);
		expect(Check(args, [{ ...settings, apiKey: "sk-x" }])).toBe(false);
	});

	it("never carries the key in a settings result, only apiKeySet and optional resolvedModel", () => {
		const { result } = DecisionModelContract.methods.getDecisionModelSettings;
		expect(Check(result, { enabled: true, apiKeySet: true })).toBe(true);
		expect(Check(result, { enabled: true, apiKeySet: true, resolvedModel: "jev-1.14.0" })).toBe(true);
		expect(Check(result, { enabled: true, apiKeySet: true, apiKey: "sk-x" })).toBe(false);
		expect(Check(result, { enabled: true, apiKeySet: true, baseUrl: "https://api.typesafe.ai/v1/" })).toBe(
			false,
		);
		expect(Check(DecisionModelContract.methods.setDecisionModelApiKey.args, [""])).toBe(false);
	});

	it("reports connection results with enabled state, optional model and known fallback reason", () => {
		const { result } = DecisionModelContract.methods.testDecisionModelConnection;
		expect(Check(result, { ok: true, enabled: true, latencyMs: 120, model: "jev-1.14.0" })).toBe(true);
		expect(Check(result, { ok: false, enabled: false, latencyMs: 1500, reason: "timeout" })).toBe(true);
		expect(Check(result, { ok: false, enabled: true, latencyMs: 1, reason: "whatever" })).toBe(false);
		expect(Check(result, { ok: true, latencyMs: 120 })).toBe(false);
	});
});
