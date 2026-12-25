import { afterEach, describe, expect, it, vi } from "vitest";
import { BoundedTtlMap } from "./bounded-ttl-map";

afterEach(() => {
	vi.useRealTimers();
});

describe("BoundedTtlMap", () => {
	it("actively deletes expired keys on get/has and shrinks size to zero", () => {
		let now = 1_000;
		const map = new BoundedTtlMap<string, number>({ maxEntries: 8, ttlMs: 500, now: () => now });
		map.set("a", 1);
		map.set("b", 2);
		expect(map.size).toBe(2);
		expect(map.get("a")).toBe(1);

		now += 500;
		expect(map.get("a")).toBeUndefined();
		expect(map.size).toBe(1);
		expect(map.has("b")).toBe(false);
		expect(map.size).toBe(0);
	});

	it("evicts least-recently-used entries when reaching maxEntries", () => {
		let now = 10_000;
		const map = new BoundedTtlMap<string, string>({ maxEntries: 3, ttlMs: 60_000, now: () => now });
		map.set("k1", "v1");
		map.set("k2", "v2");
		map.set("k3", "v3");
		// Touch k1 so k2 becomes the least-recently-used key.
		expect(map.get("k1")).toBe("v1");
		map.set("k4", "v4");

		expect(map.size).toBe(3);
		expect(map.get("k2")).toBeUndefined();
		expect(map.get("k1")).toBe("v1");
		expect(map.get("k3")).toBe("v3");
		expect(map.get("k4")).toBe("v4");

		// Prunes expired entries on set before evicting live entries.
		now += 60_000;
		map.set("k5", "v5");
		expect(map.size).toBe(1);
		expect(map.get("k5")).toBe("v5");
	});

	it("supports periodic background sweep when sweepIntervalMs is configured", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000);
		const map = new BoundedTtlMap<string, number>({
			maxEntries: 16,
			ttlMs: 1_000,
			sweepIntervalMs: 500,
		});
		map.set("x", 42);
		expect(map.size).toBe(1);

		vi.advanceTimersByTime(1_500);
		expect(map.size).toBe(0);
		map.dispose();
	});

	it("safely clamps NaN/non-finite maxEntries and ttlMs so entries never become unbounded or immortal", () => {
		let now = 5_000;
		const map = new BoundedTtlMap<string, number>({
			maxEntries: Number.NaN,
			ttlMs: Number.NaN,
			now: () => now,
		});
		map.set("a", 1);
		map.set("b", 2);
		expect(map.size).toBeLessThanOrEqual(1);
		// NaN ttlMs clamps to 0 -> immediately expired at now.
		expect(map.get("b")).toBeUndefined();
		expect(map.size).toBe(0);

		const normal = new BoundedTtlMap<string, number>({ maxEntries: 4, ttlMs: 10_000, now: () => now });
		normal.set("c", 3, Number.NaN);
		expect(normal.get("c")).toBeUndefined();
		expect(normal.size).toBe(0);
		now += 1;
		expect(normal.size).toBe(0);
	});
});
