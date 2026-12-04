import { describe, expect, it } from "vitest";
import { HARNESS_UNITS, resolveHarnessUnits } from "./harness";

describe("harness unit switches", () => {
	it("resolves default, legacy, per-unit, environment, and unknown switches", () => {
		expect(resolveHarnessUnits({}).units).toEqual(
			Object.fromEntries(HARNESS_UNITS.map((unit) => [unit, true])),
		);
		expect(
			resolveHarnessUnits({ harnessContext: false, harness: { context: true } }, "recall").units,
		).toEqual(Object.fromEntries(HARNESS_UNITS.map((unit) => [unit, false])));
		expect(resolveHarnessUnits({ harness: { recall: false, familyPrompt: false } }).units).toMatchObject({
			recall: false,
			familyPrompt: false,
			context: true,
		});
		expect(resolveHarnessUnits({}, "guard, FamilyPrompt").units).toMatchObject({
			guard: false,
			familyPrompt: false,
			context: true,
		});
		expect(resolveHarnessUnits({}, "all").units).toEqual(
			Object.fromEntries(HARNESS_UNITS.map((unit) => [unit, false])),
		);
		expect(resolveHarnessUnits({}, "guard, unknown unit, UNKNOWN").ignored).toEqual([
			"unknownunit",
			"unknown",
		]);
	});
});
