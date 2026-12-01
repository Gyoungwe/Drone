import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { PermissionsContract } from "./permissions";

describe("PermissionsContract", () => {
	it("requires structured save/probe inputs and an optional positive audit limit", () => {
		expect(Check(PermissionsContract.methods.load.args, [])).toBe(true);
		expect(Check(PermissionsContract.methods.save.args, [])).toBe(false);
		expect(Check(PermissionsContract.methods.save.args, [{ settings: {}, expectedMtimeMs: null }])).toBe(
			true,
		);
		expect(Check(PermissionsContract.methods.probe.args, [{ tool: "read", input: {} }])).toBe(true);
		expect(Check(PermissionsContract.methods.probe.args, [{ input: {} }])).toBe(false);
		expect(Check(PermissionsContract.methods.auditTail.args, [])).toBe(true);
		expect(Check(PermissionsContract.methods.auditTail.args, [50])).toBe(true);
		expect(Check(PermissionsContract.methods.auditTail.args, [0])).toBe(false);
	});

	it("accepts the three remember answers and two modes; an old strict mode is still accepted as input", () => {
		const { respondPermission, getMode, setMode } = PermissionsContract.methods;
		for (const answer of ["allow", "allowSession", "allowAlways", "deny"])
			expect(Check(respondPermission.args, ["perm-1", answer])).toBe(true);
		for (const answer of ["allowRun", "allowDir"])
			expect(Check(respondPermission.args, ["perm-1", answer])).toBe(false);
		for (const mode of ["default", "fullAccess", "strict"])
			expect(Check(setMode.args, ["s1", mode])).toBe(true);
		expect(Check(setMode.args, ["s1", "other"])).toBe(false);
		expect(Check(getMode.result, "default")).toBe(true);
		expect(Check(getMode.result, "strict")).toBe(false);
	});
});
