import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearProjectFilesCache, getProjectFilesCacheSize, walkProjectFiles } from "./files";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	clearProjectFilesCache();
	vi.useRealTimers();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("walkProjectFiles bounded TTL cache", () => {
	it("evicts expired entries after TTL and refreshes directory contents", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-26T00:00:00.000Z"));

		const dir = resolve(makeTempDir("drone-proj-ttl-"));
		writeFileSync(join(dir, "a.txt"), "hello", "utf8");

		const first = await walkProjectFiles(dir);
		expect(first).toEqual(["a.txt"]);
		expect(getProjectFilesCacheSize()).toBe(1);

		writeFileSync(join(dir, "b.txt"), "world", "utf8");
		// Within 30s TTL: returns cached snapshot.
		expect(await walkProjectFiles(dir)).toEqual(["a.txt"]);

		// Advance past 30s TTL: expired entry is actively deleted and re-scanned.
		vi.advanceTimersByTime(31_000);
		const second = await walkProjectFiles(dir);
		expect(second).toEqual(["a.txt", "b.txt"]);
		expect(getProjectFilesCacheSize()).toBe(1);
	});

	it("bounds cache size at 128 entries and evicts expired entries on subsequent writes", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-26T00:00:00.000Z"));

		const root = resolve(makeTempDir("drone-proj-cap-"));
		for (let i = 0; i < 140; i += 1) {
			const sub = resolve(root, `p-${i}`);
			mkdirSync(sub, { recursive: true });
			await walkProjectFiles(sub);
		}
		expect(getProjectFilesCacheSize()).toBeLessThanOrEqual(128);

		// Expire all 128 entries, then walk one fresh dir -> expired 128 are purged, leaving size === 1.
		vi.advanceTimersByTime(31_000);
		const fresh = resolve(root, "fresh");
		mkdirSync(fresh, { recursive: true });
		await walkProjectFiles(fresh);
		expect(getProjectFilesCacheSize()).toBe(1);
	});
});
