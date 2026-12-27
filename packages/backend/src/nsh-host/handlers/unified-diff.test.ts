import { describe, expect, it } from "vitest";
import { buildUnifiedDiff } from "./unified-diff";

describe("buildUnifiedDiff", () => {
	it("returns empty string for identical inputs", () => {
		expect(buildUnifiedDiff("file.ts", "a\nb\nc", "a\nb\nc")).toBe("");
	});

	it("handles leading line insertion without marking unchanged tail lines as modified", () => {
		const before = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
		const after = `inserted header\n${before}`;
		const diff = buildUnifiedDiff("notes.md", before, after);
		expect(diff).toContain("--- a/notes.md");
		expect(diff).toContain("+++ b/notes.md");
		expect(diff).toContain("@@ -1,3 +1,4 @@");
		expect(diff).toContain("+inserted header");
		expect(diff).toContain(" line 1");
		expect(diff).toContain(" line 3");
		expect(diff).not.toContain("-line 1");
		expect(diff).not.toContain("line 10");
	});

	it("produces separate hunks with 3 lines of context for distant middle deletions", () => {
		const lines = Array.from({ length: 20 }, (_, i) => `row-${i + 1}`);
		const before = lines.join("\n");
		const after = lines.filter((_, idx) => idx !== 4 && idx !== 15).join("\n");
		const diff = buildUnifiedDiff("data.txt", before, after);
		const hunkHeaders = diff.split("\n").filter((l) => l.startsWith("@@ "));
		expect(hunkHeaders).toEqual(["@@ -2,7 +2,6 @@", "@@ -13,7 +12,6 @@"]);
		expect(diff).toContain("-row-5");
		expect(diff).toContain("-row-16");
		expect(diff).not.toContain("+row-");
	});

	it("handles empty-to-nonempty and nonempty-to-empty diffs", () => {
		const created = buildUnifiedDiff("new.txt", "", "alpha\nbeta");
		expect(created).toContain("@@ -0,0 +1,2 @@");
		expect(created).toContain("+alpha\n+beta");

		const deleted = buildUnifiedDiff("old.txt", "alpha\nbeta", "");
		expect(deleted).toContain("@@ -1,2 +0,0 @@");
		expect(deleted).toContain("-alpha\n-beta");

		const addedTrailingNl = buildUnifiedDiff("nl.txt", "alpha\nbeta", "alpha\nbeta\n");
		expect(addedTrailingNl).toContain("@@ -1,2 +1,3 @@");
		expect(addedTrailingNl).toContain(" beta\n+");

		const removedTrailingNl = buildUnifiedDiff("nl.txt", "alpha\nbeta\n", "alpha\nbeta");
		expect(removedTrailingNl).toContain("@@ -1,3 +1,2 @@");
		expect(removedTrailingNl).toContain(" beta\n-");
	});

	it("degrades gracefully without OOM on oversized divergent files", () => {
		const before = Array.from({ length: 5000 }, (_, i) => `old-${i}`).join("\n");
		const after = Array.from({ length: 5000 }, (_, i) => `new-${i}`).join("\n");
		const diff = buildUnifiedDiff("huge.log", before, after);
		expect(diff).toContain("--- a/huge.log");
		expect(diff).toContain("+++ b/huge.log");
		expect(diff).toContain("more removed lines truncated");
		expect(diff).toContain("more added lines truncated");
	});
});
