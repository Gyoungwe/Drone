import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { DecisionModelContract } from "./decision-model";
import { channelOf } from "./define";

const settings = { enabled: true, baseUrl: "http://127.0.0.1:8080/v1", model: "jev-latest", timeoutMs: 1500 };

describe("DecisionModelContract", () => {
	it("binds every method to a desktop-only decisionModel channel", () => {
		for (const [name, method] of Object.entries(DecisionModelContract.methods)) {
			expect(channelOf(DecisionModelContract, name)).toBe(`decisionModel:${name}`);
			expect(method.access).toBe("desktop");
		}
	});

	it("validates saved settings", () => {
		const { args } = DecisionModelContract.methods.saveDecisionModelSettings;
		expect(Check(args, [settings])).toBe(true);
		expect(Check(args, [{ ...settings, baseUrl: "file:///etc/passwd" }])).toBe(false);
		expect(Check(args, [{ ...settings, timeoutMs: 50 }])).toBe(false);
		expect(Check(args, [{ ...settings, timeoutMs: 20_000 }])).toBe(false);
		expect(Check(args, [{ ...settings, model: "" }])).toBe(false);
		expect(Check(args, [{ ...settings, apiKey: "sk-x" }])).toBe(false);
	});

	it("never carries the key in a settings result, only whether it is set", () => {
		const { result } = DecisionModelContract.methods.getDecisionModelSettings;
		expect(Check(result, { ...settings, apiKeySet: true })).toBe(true);
		expect(Check(result, { ...settings, apiKeySet: true, apiKey: "sk-x" })).toBe(false);
		expect(Check(DecisionModelContract.methods.setDecisionModelApiKey.args, [""])).toBe(false);
	});

	it("reports connection results with a known fallback reason", () => {
		const { result } = DecisionModelContract.methods.testDecisionModelConnection;
		expect(Check(result, { ok: true, latencyMs: 120 })).toBe(true);
		expect(Check(result, { ok: false, latencyMs: 1500, reason: "timeout" })).toBe(true);
		expect(Check(result, { ok: false, latencyMs: 1, reason: "whatever" })).toBe(false);
	});
});
