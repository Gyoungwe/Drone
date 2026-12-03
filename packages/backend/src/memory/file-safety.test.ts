import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { removeMemoryEntry, writeMemoryEntry } from "../project/project-memory";
import { MEMORY_TRASH_DIR, trashMemoryFile, writeMemoryFileSafely } from "./file-safety";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-memory-safety-"));
	dirs.push(dir);
	return dir;
}
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

it("moves a deleted entry into a trash slot with path, hash, operation id and time", () => {
	const dir = temp();
	writeFileSync(join(dir, "project_a.md"), "old body");
	const record = trashMemoryFile(dir, "project_a.md", "op-1");
	expect(existsSync(join(dir, "project_a.md"))).toBe(false);
	expect(readFileSync(record.keptPath, "utf8")).toBe("old body");
	expect(record).toMatchObject({ operationId: "op-1", action: "delete", sha256: sha("old body") });
	expect(record.originalPath.endsWith("project_a.md")).toBe(true);
	const stored = JSON.parse(readFileSync(join(dir, MEMORY_TRASH_DIR, "op-1", "record.json"), "utf8"));
	expect(stored).toEqual(record);
});

it("backs up existing content before an overwrite and verifies the new content", () => {
	const dir = temp();
	writeFileSync(join(dir, "project_a.md"), "v1");
	const backup = writeMemoryFileSafely(dir, "project_a.md", "v2", "op-2");
	expect(readFileSync(join(dir, "project_a.md"), "utf8")).toBe("v2");
	expect(backup).toMatchObject({ action: "overwrite", sha256: sha("v1") });
	expect(readFileSync(backup?.keptPath ?? "", "utf8")).toBe("v1");
	expect(writeMemoryFileSafely(dir, "project_new.md", "fresh")).toBeUndefined();
	expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

it("refuses an entry whose real path leaves the memory directory", () => {
	const dir = temp();
	const outside = join(temp(), "secret.md");
	writeFileSync(outside, "outside");
	symlinkSync(outside, join(dir, "project_link.md"));
	expect(() => trashMemoryFile(dir, "project_link.md")).toThrow("escapes its directory");
	expect(readFileSync(outside, "utf8")).toBe("outside");
});

it("refuses a trash directory that is a link out of the memory directory", () => {
	const dir = temp();
	const outside = temp();
	writeFileSync(join(dir, "project_a.md"), "kept here");
	symlinkSync(outside, join(dir, MEMORY_TRASH_DIR));
	expect(() => trashMemoryFile(dir, "project_a.md", "op-3")).toThrow("escapes its directory");
	expect(() => writeMemoryFileSafely(dir, "project_a.md", "v2", "op-4")).toThrow("escapes its directory");
	expect(readFileSync(join(dir, "project_a.md"), "utf8")).toBe("kept here");
	expect(readdirSync(outside)).toEqual([]);
});

it("memory entry removal and rewrite keep the old text recoverable", () => {
	const dir = temp();
	const entry = { name: "Batch", description: "d", type: "project" as const, body: "first" };
	const { file } = writeMemoryEntry(dir, entry, () => true);
	writeMemoryEntry(dir, { ...entry, body: "second" }, () => true);
	removeMemoryEntry(dir, file, "user");
	const kept = readdirSync(join(dir, MEMORY_TRASH_DIR)).map((slot) =>
		readFileSync(join(dir, MEMORY_TRASH_DIR, slot, file), "utf8"),
	);
	expect(kept.some((text) => text.includes("first"))).toBe(true);
	expect(kept.some((text) => text.includes("second"))).toBe(true);
	expect(existsSync(join(dir, file))).toBe(false);
});
