import { describe, expect, it } from "vitest";
import { stableStringify } from "../src/stable-json";

describe("stableStringify", () => {
	it("produces identical output regardless of key insertion order", () => {
		const a = { b: 2, a: 1, nested: { z: true, m: [3, { y: "y", x: "x" }] } };
		const b = { nested: { m: [3, { x: "x", y: "y" }], z: true }, a: 1, b: 2 };
		expect(stableStringify(a)).toBe(stableStringify(b));
		expect(stableStringify(a)).toBe('{"a":1,"b":2,"nested":{"m":[3,{"x":"x","y":"y"}],"z":true}}');
	});

	it("omits undefined and function properties on objects while preserving array slots as null", () => {
		const input = {
			keep: "ok",
			undef: undefined,
			fn: () => 42,
			arr: [1, undefined, () => "x", null],
		};
		expect(stableStringify(input)).toBe('{"arr":[1,null,null,null],"keep":"ok"}');
	});

	it("handles primitive and top-level undefined values", () => {
		expect(stableStringify(undefined)).toBe("null");
		expect(stableStringify(null)).toBe("null");
		expect(stableStringify(42)).toBe("42");
		expect(stableStringify("hi")).toBe('"hi"');
		expect(stableStringify(false)).toBe("false");
	});
});
