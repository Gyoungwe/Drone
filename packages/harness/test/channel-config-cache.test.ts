import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearChannelWatchEnabledCache,
	getChannelWatchEnabledCacheSize,
	readChannelWatchEnabled,
} from "../src/channel/config.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	clearChannelWatchEnabledCache();
	vi.useRealTimers();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("channel config bounded TTL cache", () => {
	it("actively evicts expired entries and caps cache size at 128", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-26T00:00:00.000Z"));

		const root = resolve(makeTempDir("harness-channel-cache-"));
		for (let i = 0; i < 140; i += 1) {
			expect(readChannelWatchEnabled(resolve(root, `agent-${i}`))).toBe(true);
		}
		expect(getChannelWatchEnabledCacheSize()).toBeLessThanOrEqual(128);

		vi.advanceTimersByTime(2_500);
		expect(readChannelWatchEnabled(resolve(root, "fresh-agent"))).toBe(true);
		expect(getChannelWatchEnabledCacheSize()).toBe(1);
	});
});
