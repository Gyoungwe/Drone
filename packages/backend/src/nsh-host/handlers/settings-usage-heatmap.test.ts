import { expect, it } from "vitest";
import {
	buildUsageHeatmap,
	buildUsageReport,
	DAILY_RETENTION_DAYS,
	emptyUsageSnapshot,
	HEATMAP_DAYS,
	incrementDailyBucket,
	normalizeDaily,
	resetDailyCategory,
	shiftUtcDateKey,
	toUtcDateKey,
} from "./settings-usage-heatmap";

const z = { skills: 0, mcp: 0, connectors: 0, plugins: 0, tools: 0, ui: 0 };
const dayOf = (o: Partial<typeof z & { total: number }> = {}) => ({ total: 0, ...z, ...o });

it("generates a 53-week (371-day) ascending heatmap ending today and prunes daily buckets > 375 days", () => {
	const now = new Date("2026-12-13T12:00:00.000Z");
	const today = toUtcDateKey(now);
	const keepDay = shiftUtcDateKey(now, -(DAILY_RETENTION_DAYS - 1));
	const pruneDay = shiftUtcDateKey(now, -DAILY_RETENTION_DAYS);

	let daily = normalizeDaily(
		{
			[pruneDay]: dayOf({ total: 4, skills: 4 }),
			[keepDay]: dayOf({ total: 3, skills: 1, mcp: 2 }),
			"2026-02-30": dayOf({ total: 9, ui: 9 }),
			"not-a-date": dayOf({ total: 2, tools: 2 }),
		},
		now,
	);
	expect(Object.hasOwn(daily, pruneDay)).toBe(false);
	expect(daily[keepDay]).toEqual(dayOf({ total: 3, skills: 1, mcp: 2 }));

	for (const cat of ["skills", "mcp", "mcp", "connectors", "plugins", "tools", "ui"] as const) {
		daily = incrementDailyBucket(daily, cat, now);
	}
	const snap = { ...emptyUsageSnapshot(), daily };
	const heatmap = buildUsageHeatmap(snap, now);
	expect(heatmap).toHaveLength(HEATMAP_DAYS);
	expect(heatmap[0]?.date).toBe(shiftUtcDateKey(now, -370));
	expect(heatmap[HEATMAP_DAYS - 1]).toEqual({
		date: today,
		...dayOf({ total: 7, skills: 1, mcp: 2, connectors: 1, plugins: 1, tools: 1, ui: 1 }),
		tokens: 0,
		requests: 0,
		costUsd: 0,
		sessions: 0,
		toolCalls: 0,
	});

	resetDailyCategory(daily, "mcp");
	expect(daily[today]).toEqual(dayOf({ total: 5, skills: 1, connectors: 1, plugins: 1, tools: 1, ui: 1 }));
	expect(daily[keepDay]).toEqual(dayOf({ total: 1, skills: 1 }));
});

it("backfills Wave E2 items into heatmap only for dates missing from daily", () => {
	const now = new Date("2026-12-13T12:00:00.000Z");
	const d1 = shiftUtcDateKey(now, -1);
	const today = toUtcDateKey(now);
	const snap = {
		...emptyUsageSnapshot(),
		skills: { "nature-figure": { count: 4, lastUsedAt: `${d1}T08:00:00.000Z` } },
		ui: { "screen:literature": { count: 5, lastUsedAt: `${today}T09:00:00.000Z` } },
		daily: { [today]: dayOf({ total: 1, ui: 1 }) },
	};
	const report = buildUsageReport(snap, {}, now);
	expect(report.heatmap.find((p) => p.date === d1)).toEqual({
		date: d1,
		...dayOf({ total: 4, skills: 4 }),
		tokens: 0,
		requests: 0,
		costUsd: 0,
		sessions: 0,
		toolCalls: 0,
	});
	// Today is present in daily, so backfill does not double-count it
	expect(report.heatmap[HEATMAP_DAYS - 1]).toEqual({
		date: today,
		...dayOf({ total: 1, ui: 1 }),
		tokens: 0,
		requests: 0,
		costUsd: 0,
		sessions: 0,
		toolCalls: 0,
	});
});
