import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { atomicWriteFile, atomicWriteFileSync } from "../src/atomic-write";

const dirs: string[] = [];

function makeDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-atomic-write-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) {
		const dir = dirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("atomicWriteFile / atomicWriteFileSync", () => {
	it("handles concurrent writes to the same target without colliding on temp paths", async () => {
		const dir = makeDir();
		const target = join(dir, "nested", "state.json");
		const payloads = Array.from({ length: 24 }, (_, idx) => JSON.stringify({ idx }));

		await Promise.all(payloads.map((payload) => atomicWriteFile(target, payload)));

		const final = readFileSync(target, "utf8");
		expect(payloads).toContain(final);
		expect(readdirSync(join(dir, "nested")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("preserves explicit file mode for string and binary payloads", async () => {
		const dir = makeDir();
		const asyncTarget = join(dir, "secret.bin");
		const syncTarget = join(dir, "secret.txt");
		const bytes = Buffer.from([1, 2, 3, 4]);

		await atomicWriteFile(asyncTarget, bytes, { mode: 0o600 });
		atomicWriteFileSync(syncTarget, "top-secret", { mode: 0o600 });

		expect(readFileSync(asyncTarget)).toEqual(bytes);
		expect(readFileSync(syncTarget, "utf8")).toBe("top-secret");
		if (process.platform !== "win32") {
			expect(statSync(asyncTarget).mode & 0o777).toBe(0o600);
			expect(statSync(syncTarget).mode & 0o777).toBe(0o600);
		}
	});

	it("cleans up temp file when async write fails before commit", async () => {
		const dir = makeDir();
		const target = join(dir, "data.json");

		await expect(
			atomicWriteFile(target, "{}", {
				beforeCommit: async () => {
					expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toHaveLength(1);
					throw new Error("aborted before rename");
				},
			}),
		).rejects.toThrow("aborted before rename");

		expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("cleans up temp file when sync rename fails", () => {
		const dir = makeDir();
		const targetAsDir = join(dir, "existing-dir");
		mkdirSync(targetAsDir);

		expect(() => atomicWriteFileSync(targetAsDir, "content")).toThrow();
		expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});
});
