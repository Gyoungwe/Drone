import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { channelOf } from "./define";
import { RESOURCE_BRIEF_BATCH, ResourceBriefsContract, resourceBriefKey } from "./resource-briefs";

const item = { kind: "skill", id: "scanpy", name: "scanpy", description: "Single-cell analysis" } as const;

describe("ResourceBriefsContract", () => {
	it("binds the three desktop methods to resourceBriefs channels", () => {
		for (const method of ["getResourceBriefs", "generateResourceBriefs", "setResourceBrief"] as const) {
			expect(channelOf(ResourceBriefsContract, method)).toBe(`resourceBriefs:${method}`);
			expect(ResourceBriefsContract.methods[method].access).toBe("desktop");
		}
	});

	it("caps one generation call at the batch size and rejects unknown kinds", () => {
		const { args } = ResourceBriefsContract.methods.generateResourceBriefs;
		expect(Check(args, [Array(RESOURCE_BRIEF_BATCH).fill(item)])).toBe(true);
		expect(Check(args, [Array(RESOURCE_BRIEF_BATCH + 1).fill(item)])).toBe(false);
		expect(Check(args, [[{ ...item, kind: "connector" }]])).toBe(false);
	});

	it("accepts user edits only for known keys and within the length cap", () => {
		const { args } = ResourceBriefsContract.methods.setResourceBrief;
		expect(Check(args, ["skill:scanpy", "单细胞数据分析"])).toBe(true);
		expect(Check(args, ["skill:scanpy", ""])).toBe(true);
		expect(Check(args, ["bogus:scanpy", "单细胞"])).toBe(false);
		expect(Check(args, ["skill:scanpy", "长".repeat(61)])).toBe(false);
	});

	it("builds keys that match the skills page row ids", () => {
		expect(resourceBriefKey(item)).toBe("skill:scanpy");
		expect(resourceBriefKey({ kind: "plugin", id: "user:npm:pi-foo" })).toBe("plugin:user:npm:pi-foo");
	});
});
