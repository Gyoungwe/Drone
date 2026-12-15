import type * as T from "../types";
import {
	type DailyTokenStats,
	emptyTokenTotals,
	type SessionTokenUsageSummary,
} from "./settings-usage-tokens";

export const USAGE_CATEGORIES = [
	"skills",
	"mcp",
	"connectors",
	"plugins",
	"tools",
	"ui",
] as const satisfies readonly T.UsageCategory[];

export const HEATMAP_DAYS = 371;
export const DAILY_RETENTION_DAYS = 375;

const DAY_MS = 86_400_000;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

const CATEGORY_LABELS: Record<T.UsageCategory, string> = {
	skills: "技能",
	mcp: "MCP 服务",
	connectors: "连接器",
	plugins: "插件",
	tools: "工具",
	ui: "界面功能",
};

const RETIRE_LABELS: Record<"skills" | "mcp" | "plugins", string> = {
	skills: "已安装技能",
	mcp: "已配置 MCP 服务",
	plugins: "已安装插件",
};

export type UsageCounter = { count: number; lastUsedAt: string };

export interface UsageDailyBucket {
	total: number;
	skills: number;
	mcp: number;
	connectors: number;
	plugins: number;
	tools: number;
	ui: number;
}

export type UsageStatsSnapshot = {
	version: 1;
	daily: Record<string, UsageDailyBucket>;
} & Record<T.UsageCategory, Record<string, UsageCounter>>;

export interface InstalledUsageCatalog {
	readonly skills?: readonly string[];
	readonly mcp?: readonly string[];
	readonly plugins?: readonly string[];
}

export const emptyDailyBucket = (): UsageDailyBucket => ({
	total: 0,
	skills: 0,
	mcp: 0,
	connectors: 0,
	plugins: 0,
	tools: 0,
	ui: 0,
});

export const emptyUsageSnapshot = (): UsageStatsSnapshot => ({
	version: 1,
	skills: {},
	mcp: {},
	connectors: {},
	plugins: {},
	tools: {},
	ui: {},
	daily: {},
});

export function toUtcDateKey(date: Date = new Date()): string {
	return date.toISOString().slice(0, 10);
}

export function shiftUtcDateKey(now: Date, deltaDays: number): string {
	const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	return new Date(base + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

export function isValidDateKey(raw: string): boolean {
	if (!DATE_KEY_RE.test(raw)) return false;
	const [y, m, d] = raw.split("-").map(Number);
	if (y === undefined || m === undefined || d === undefined) return false;
	const dt = new Date(Date.UTC(y, m - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const toNonNegInt = (raw: unknown): number =>
	typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;

export function normalizeDaily(raw: unknown, now: Date = new Date()): Record<string, UsageDailyBucket> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const cutoff = shiftUtcDateKey(now, -(DAILY_RETENTION_DAYS - 1));
	const entries: Array<[string, UsageDailyBucket]> = [];
	for (const [dateKey, val] of Object.entries(raw as Record<string, unknown>)) {
		if (!isValidDateKey(dateKey) || dateKey < cutoff) continue;
		if (!val || typeof val !== "object" || Array.isArray(val)) continue;
		const rec = val as Record<string, unknown>;
		const bucket = emptyDailyBucket();
		for (const cat of USAGE_CATEGORIES) {
			bucket[cat] = toNonNegInt(rec[cat]);
			bucket.total += bucket[cat];
		}
		if (bucket.total > 0) entries.push([dateKey, bucket]);
	}
	entries.sort((a, b) => a[0].localeCompare(b[0]));
	return Object.fromEntries(entries);
}

export function incrementDailyBucket(
	daily: Record<string, UsageDailyBucket>,
	category: T.UsageCategory,
	now: Date,
): Record<string, UsageDailyBucket> {
	const dayKey = toUtcDateKey(now);
	const existing = Object.hasOwn(daily, dayKey) ? daily[dayKey] : undefined;
	const bucket: UsageDailyBucket = existing ? { ...existing } : emptyDailyBucket();
	bucket[category] += 1;
	bucket.total += 1;
	return normalizeDaily({ ...daily, [dayKey]: bucket }, now);
}

export function resetDailyCategory(daily: Record<string, UsageDailyBucket>, category: T.UsageCategory): void {
	for (const [dateKey, bucket] of Object.entries(daily)) {
		bucket[category] = 0;
		bucket.total = USAGE_CATEGORIES.reduce((sum, cat) => sum + bucket[cat], 0);
		if (bucket.total <= 0) delete daily[dateKey];
	}
}

export function buildUsageHeatmap(
	snap: UsageStatsSnapshot,
	now: Date = new Date(),
	tokenDaily: Readonly<Record<string, DailyTokenStats>> = {},
): T.UsageDailyPoint[] {
	const backfill: Record<string, UsageDailyBucket> = {};
	for (const cat of USAGE_CATEGORIES) {
		for (const item of Object.values(snap[cat])) {
			const day = item.lastUsedAt.slice(0, 10);
			if (!isValidDateKey(day) || Object.hasOwn(snap.daily, day)) continue;
			const bucket = (Object.hasOwn(backfill, day) ? backfill[day] : undefined) ?? emptyDailyBucket();
			bucket[cat] += item.count;
			bucket.total += item.count;
			backfill[day] = bucket;
		}
	}
	const points: T.UsageDailyPoint[] = [];
	for (let offset = -(HEATMAP_DAYS - 1); offset <= 0; offset += 1) {
		const date = shiftUtcDateKey(now, offset);
		const src = Object.hasOwn(snap.daily, date)
			? snap.daily[date]
			: Object.hasOwn(backfill, date)
				? backfill[date]
				: undefined;
		const tok = Object.hasOwn(tokenDaily, date) ? tokenDaily[date] : undefined;
		points.push({
			date,
			total: src?.total ?? 0,
			skills: src?.skills ?? 0,
			mcp: src?.mcp ?? 0,
			connectors: src?.connectors ?? 0,
			plugins: src?.plugins ?? 0,
			tools: src?.tools ?? 0,
			ui: src?.ui ?? 0,
			tokens: tok?.tokens ?? 0,
			requests: tok?.requests ?? 0,
			costUsd: tok?.costUsd ?? 0,
			sessions: tok?.sessions ?? 0,
			toolCalls: tok?.toolCalls ?? 0,
		});
	}
	return points;
}

const sortBucket = (bucket: Record<string, UsageCounter>): T.UsageCounterItem[] =>
	Object.entries(bucket)
		.map(([key, val]) => ({ key, count: val.count, lastUsedAt: val.lastUsedAt }))
		.sort(
			(a, b) => b.count - a.count || b.lastUsedAt.localeCompare(a.lastUsedAt) || a.key.localeCompare(b.key),
		);

function buildRecommendations(
	sorted: Record<T.UsageCategory, readonly T.UsageCounterItem[]>,
	snap: UsageStatsSnapshot,
	sampleCount: number,
	catalog: InstalledUsageCatalog,
): T.UsageRecommendation[] {
	const recs: T.UsageRecommendation[] = [];
	for (const category of USAGE_CATEGORIES) {
		const label = CATEGORY_LABELS[category];
		for (const x of sorted[category].filter((i) => i.count >= 5).slice(0, 3)) {
			const reason = `${label}「${x.key}」已高频使用 ${x.count} 次，建议置顶或固定到常用区。`;
			recs.push({ kind: "promote", category, key: x.key, count: x.count, reason });
		}
	}
	if (sampleCount < 10) return recs;
	for (const category of ["skills", "mcp", "plugins"] as const) {
		const list = catalog[category] ?? [];
		const bucket = snap[category];
		const label = RETIRE_LABELS[category];
		const seen = new Set<string>();
		for (const name of list) {
			if (seen.size >= 5) break;
			if (!name || seen.has(name) || Object.hasOwn(bucket, name)) continue;
			seen.add(name);
			const reason = `${label}「${name}」累计使用 0 次，可评估是否停用或精简以减少干扰。`;
			recs.push({ kind: "retire_candidate", category, key: name, count: 0, reason });
		}
	}
	return recs;
}

function mergeRankCounters(
	primary: readonly T.UsageCounterItem[],
	extra?: ReadonlyMap<string, { count: number; lastUsedAt: string }>,
	preferExtraOnly = false,
): T.UsageCounterItem[] {
	const map = new Map<string, { count: number; lastUsedAt: string }>();
	if (!preferExtraOnly) {
		for (const item of primary) {
			const prev = map.get(item.key);
			map.set(item.key, {
				count: (prev?.count ?? 0) + item.count,
				lastUsedAt: prev && prev.lastUsedAt > item.lastUsedAt ? prev.lastUsedAt : item.lastUsedAt,
			});
		}
	}
	if (extra) {
		for (const [key, rec] of extra) {
			const prev = map.get(key);
			map.set(key, {
				count: preferExtraOnly ? rec.count : Math.max(prev?.count ?? 0, rec.count),
				lastUsedAt: prev && prev.lastUsedAt > rec.lastUsedAt ? prev.lastUsedAt : rec.lastUsedAt,
			});
		}
	}
	return Array.from(map.entries())
		.map(([key, val]) => ({ key, count: val.count, lastUsedAt: val.lastUsedAt }))
		.sort(
			(a, b) => b.count - a.count || b.lastUsedAt.localeCompare(a.lastUsedAt) || a.key.localeCompare(b.key),
		)
		.slice(0, 8);
}

function buildRankings(
	sorted: Record<T.UsageCategory, T.UsageCounterItem[]>,
	tokenSummary?: SessionTokenUsageSummary,
): T.UsageRankings {
	const isFiltered = Boolean(tokenSummary?.selectedDate) || (tokenSummary?.range ?? "all") !== "all";
	const skillsAndMcp = mergeRankCounters([...sorted.skills, ...sorted.mcp]);
	const tools = mergeRankCounters(sorted.tools, tokenSummary?.toolCounts, isFiltered);
	return {
		projects: tokenSummary?.projectRankings ?? [],
		skills: skillsAndMcp,
		tools,
		commands: tokenSummary?.commandRankings ?? [],
	};
}

const EMPTY_TOKEN_BREAKDOWN: T.UsageTokenBreakdown = {
	estimatedBreakdown: true,
	totalTokens: 0,
	toolCallsAndResults: 0,
	modelThinking: 0,
	systemAndTools: 0,
	userAndContext: 0,
	modelReply: 0,
};

const EMPTY_TIMING_BREAKDOWN: T.UsageTimingBreakdown = {
	granular: false,
	activeDurationMs: 0,
	modelRequests: 0,
	modelTotalMs: 0,
	toolExecMs: 0,
	otherMs: 0,
	avgOutputTokPerSec: 0,
};

export function buildUsageReport(
	snap: UsageStatsSnapshot,
	installed: readonly string[] | InstalledUsageCatalog = {},
	now: Date = new Date(),
	tokenSummary?: SessionTokenUsageSummary,
): T.UsageStatsReport {
	const catalog: InstalledUsageCatalog = Array.isArray(installed)
		? { skills: installed }
		: (installed as InstalledUsageCatalog);
	const sorted: Record<T.UsageCategory, T.UsageCounterItem[]> = {
		skills: sortBucket(snap.skills),
		mcp: sortBucket(snap.mcp),
		connectors: sortBucket(snap.connectors),
		plugins: sortBucket(snap.plugins),
		tools: sortBucket(snap.tools),
		ui: sortBucket(snap.ui),
	};
	const sum = (cat: T.UsageCategory) => sorted[cat].reduce((a, b) => a + b.count, 0);
	const byCat = {
		skills: sum("skills"),
		mcp: sum("mcp"),
		connectors: sum("connectors"),
		plugins: sum("plugins"),
		tools: sum("tools"),
		ui: sum("ui"),
	};
	const totals = { all: USAGE_CATEGORIES.reduce((a, c) => a + byCat[c], 0), ...byCat };
	const models = tokenSummary?.models ?? [];
	const allTimes = [
		...USAGE_CATEGORIES.flatMap((c) => sorted[c].map((i) => i.lastUsedAt)),
		...models.map((m) => m.lastUsedAt),
	];
	const updatedAt = allTimes.reduce<string | null>(
		(latest, ts) => (!latest || ts > latest ? ts : latest),
		null,
	);
	return {
		version: 1,
		updatedAt,
		range: tokenSummary?.range ?? "all",
		selectedDate: tokenSummary?.selectedDate ?? null,
		totals,
		tokenTotals: tokenSummary?.totals ?? emptyTokenTotals(),
		sessions: tokenSummary?.sessions ?? { total: 0, archived: 0, turns: 0, pricedSessions: 0 },
		toolsSummary: tokenSummary?.toolsSummary ?? { calls: 0, execDurationMs: 0, errors: 0 },
		tokenBreakdown: tokenSummary?.tokenBreakdown ?? EMPTY_TOKEN_BREAKDOWN,
		timing: tokenSummary?.timing ?? EMPTY_TIMING_BREAKDOWN,
		rankings: buildRankings(sorted, tokenSummary),
		heatmap: buildUsageHeatmap(snap, now, tokenSummary?.daily),
		...sorted,
		models,
		recommendations: buildRecommendations(sorted, snap, totals.all - totals.ui, catalog),
	};
}
