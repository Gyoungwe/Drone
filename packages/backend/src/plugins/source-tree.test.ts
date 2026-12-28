import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	assertSafeTreeRelativePath,
	copyStaticSnapshot,
	readSafeSourceTree,
	validateSourceTreeEntries,
} from "./source-tree";

describe("source-tree security guardrails", () => {
	it("rejects path traversal, absolute paths, drive letters, backslashes, and prototype keys", () => {
		for (const bad of [
			"../secret.txt",
			"skills/../../etc/passwd",
			"/etc/passwd",
			"C:/Windows/System32",
			"skills\\foo\\SKILL.md",
			"skills/\0evil/SKILL.md",
			"__proto__/pollute.json",
			"skills/constructor/SKILL.md",
			"skills/prototype/SKILL.md",
		]) {
			expect(() => assertSafeTreeRelativePath(bad), `expected ${bad} to be rejected`).toThrow();
		}
	});

	it("rejects case-insensitive collisions and zip-bomb size/count limits", () => {
		expect(() =>
			validateSourceTreeEntries([
				{ relativePath: "skills/demo/SKILL.md", content: Buffer.from("a") },
				{ relativePath: "skills/demo/skill.md", content: Buffer.from("b") },
			]),
		).toThrow(/CASE_COLLISION|collision/iu);

		expect(() =>
			validateSourceTreeEntries([{ relativePath: "big.bin", content: Buffer.alloc(1024, 0x61) }], {
				maxFileBytes: 512,
			}),
		).toThrow(/exceeds max size/iu);

		expect(() =>
			validateSourceTreeEntries(
				[
					{ relativePath: "a.txt", content: Buffer.alloc(400, 0x61) },
					{ relativePath: "b.txt", content: Buffer.alloc(400, 0x61) },
				],
				{ maxTotalBytes: 600 },
			),
		).toThrow(/exceeds limit/iu);

		expect(() =>
			validateSourceTreeEntries(
				[
					{ relativePath: "a.txt", content: Buffer.from("1") },
					{ relativePath: "b.txt", content: Buffer.from("2") },
					{ relativePath: "c.txt", content: Buffer.from("3") },
				],
				{ maxFiles: 2 },
			),
		).toThrow(/file count exceeds/iu);
	});

	it("refuses symlinks in local plugin directory and copies static snapshots as 0600 files", async ({
		onTestFinished,
	}) => {
		const root = await mkdtemp(join(tmpdir(), "drone-src-tree-"));
		onTestFinished(() => rm(root, { recursive: true, force: true }));

		const goodDir = join(root, "good");
		await mkdir(join(goodDir, "skills", "demo"), { recursive: true });
		await writeFile(join(goodDir, "plugin.json"), JSON.stringify({ name: "demo" }));
		await writeFile(join(goodDir, "skills", "demo", "SKILL.md"), "# Demo\n");

		const files = await readSafeSourceTree(goodDir);
		expect(files.map((f) => f.relativePath)).toEqual(["plugin.json", "skills/demo/SKILL.md"]);

		const dest = join(root, "snapshot");
		await copyStaticSnapshot(files, dest);
		const copied = await readFile(join(dest, "skills", "demo", "SKILL.md"), "utf8");
		expect(copied).toBe("# Demo\n");
		const st = await stat(join(dest, "plugin.json"));
		expect(st.mode & 0o111).toBe(0);

		const symDir = join(root, "sym");
		await mkdir(symDir, { recursive: true });
		await symlink(join(goodDir, "plugin.json"), join(symDir, "plugin.json"));
		await expect(readSafeSourceTree(symDir)).rejects.toMatchObject({ code: "INVALID_PATH" });
	});
});
