import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isInsideRoot } from "./path-containment";

describe("isInsideRoot", () => {
	const root = join("/", "workspace", "project");

	it("accepts the root directory itself", () => {
		expect(isInsideRoot(root, root)).toBe(true);
	});

	it("accepts direct and nested children inside root", () => {
		expect(isInsideRoot(root, join(root, "file.txt"))).toBe(true);
		expect(isInsideRoot(root, join(root, "nested", "dir", "report.pdf"))).toBe(true);
	});

	it("rejects parent and sibling directories including prefix-sharing names", () => {
		expect(isInsideRoot(root, join("/", "workspace"))).toBe(false);
		expect(isInsideRoot(root, join("/", "workspace", "project-other"))).toBe(false);
		expect(isInsideRoot(root, join("/", "workspace", "project-other", "file.txt"))).toBe(false);
		expect(isInsideRoot(root, join(root, "..", "secret.txt"))).toBe(false);
	});
});
