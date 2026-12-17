import { resolve } from "node:path";
import { expect, it } from "vitest";
import { isPathWithinRoot } from "./child-path";

it("compares NFC and NFD paths on case-folding platforms without admitting the root in strict mode", () => {
	const root = resolve("café");
	const alias = root.normalize("NFD");
	for (const platform of ["win32", "darwin"] as const) {
		expect(isPathWithinRoot(root, resolve(alias, "child"), true, platform)).toBe(true);
		expect(isPathWithinRoot(root, alias, true, platform)).toBe(false);
		expect(isPathWithinRoot(root, alias, false, platform)).toBe(true);
	}
	expect(isPathWithinRoot(root, alias, false, "linux")).toBe(false);
});
