import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { channelOf } from "./define";
import { PluginRoutesContract } from "./plugin-routes";

describe("plugin routing contract", () => {
	it("keeps one neutral channel for every route group", () => {
		expect(channelOf(PluginRoutesContract, "invoke")).toBe("pluginRoutes:invoke");
		expect(Object.keys(PluginRoutesContract.methods)).toEqual(["invoke"]);
	});

	it("carries the group and the operation inside the envelope", () => {
		const args = PluginRoutesContract.methods.invoke.args;
		for (const domain of ["knowledge", "daily", "zotero"]) {
			expect(Check(args, [{ domain, operation: "overview", input: { cwd: "/tmp" } }])).toBe(true);
		}
	});

	it("rejects unknown groups, empty operations and unknown envelope fields", () => {
		const args = PluginRoutesContract.methods.invoke.args;
		expect(Check(args, [{ domain: "knowledge", operation: "overview" }])).toBe(true);
		expect(Check(args, [{ domain: "research", operation: "overview" }])).toBe(false);
		expect(Check(args, [{ operation: "overview" }])).toBe(false);
		expect(Check(args, [{ domain: "knowledge", operation: "" }])).toBe(false);
		expect(Check(args, [{ domain: "knowledge", input: {} }])).toBe(false);
		expect(Check(args, [{ domain: "knowledge", operation: "overview", extra: 1 }])).toBe(false);
		expect(Check(args, [])).toBe(false);
	});

	it("keeps the plugin event channel for host-side subscribers", () => {
		expect(channelOf(PluginRoutesContract, "event")).toBe("pluginRoutes:event");
	});
});
