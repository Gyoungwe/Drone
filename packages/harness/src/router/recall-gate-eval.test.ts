import { describe, expect, it } from "vitest";
import { evaluateRecallGate } from "./recall-gate-eval.ts";

describe("recall gate dimension evaluation", () => {
	it("keeps confident dimensions while only falling back uncertain session dimensions", () => {
		expect(
			evaluateRecallGate({
				needVault: { value: false, confidence: 0.94 },
				needSessionRecall: { value: true, confidence: 0.91 },
				needTemporal: { value: false, confidence: 0.53 },
			}),
		).toEqual({
			needVault: false,
			needSessionRecall: true,
			needTemporal: true,
			uncertain: ["needTemporal"],
		});
	});

	it("keeps Vault gated off and falls back to local recall when the model is unavailable", () => {
		expect(evaluateRecallGate(undefined)).toEqual({
			needVault: false,
			needSessionRecall: true,
			needTemporal: true,
			uncertain: ["needVault", "needSessionRecall", "needTemporal"],
		});
	});
});
