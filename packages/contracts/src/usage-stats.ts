import { parseJsonObject } from "./json-utils.ts";
import type { UsageCategory } from "./nsh-protocol/types-usage.ts";

export const USAGE_STATS_VERSION = 1 as const;
export const USAGE_STATS_MAX_ENTRIES = 500;
export const USAGE_CATEGORIES: readonly UsageCategory[] = [
	"skills",
	"mcp",
	"connectors",
	"plugins",
	"tools",
	"ui",
];

export interface UsageCounter {
	count: number;
	lastUsedAt: string;
}

export interface UsageDailyBucket {
	total: number;
	skills: number;
	mcp: number;
	connectors: number;
	plugins: number;
	tools: number;
	ui: number;
}

export interface UsageStatsSnapshot {
	version: 1;
	skills: Record<string, UsageCounter>;
	mcp: Record<string, UsageCounter>;
	connectors: Record<string, UsageCounter>;
	plugins: Record<string, UsageCounter>;
	tools: Record<string, UsageCounter>;
	ui: Record<string, UsageCounter>;
	daily: Record<string, UsageDailyBucket>;
}

const SAFE_KEY_RE = /^[a-zA-Z0-9._:@-]{1,80}$/;
const SCOPED_PKG_KEY_RE = /^@[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:-]+$/;
const VALID_CATEGORIES = new Set<UsageCategory>(USAGE_CATEGORIES);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype", "."]);

export function normalizeUsageCap(value?: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1
		? Math.floor(value)
		: USAGE_STATS_MAX_ENTRIES;
}

export function isUsageCategory(raw: unknown): raw is UsageCategory {
	return typeof raw === "string" && VALID_CATEGORIES.has(raw as UsageCategory);
}

export function sanitizeUsageKey(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const s = raw.trim();
	if (s.length === 0 || s.length > 80 || s.includes("..") || RESERVED_KEYS.has(s)) return undefined;
	return SAFE_KEY_RE.test(s) || SCOPED_PKG_KEY_RE.test(s) ? s : undefined;
}

export function emptyUsageStatsSnapshot(): UsageStatsSnapshot {
	return { version: 1, skills: {}, mcp: {}, connectors: {}, plugins: {}, tools: {}, ui: {}, daily: {} };
}

export function normalizeUsageBucket(
	raw: unknown,
	maxEntries = USAGE_STATS_MAX_ENTRIES,
): Record<string, UsageCounter> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const cap = normalizeUsageCap(maxEntries);
	const entries: Array<[string, UsageCounter]> = [];
	for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
		const safeKey = sanitizeUsageKey(key);
		if (!safeKey || !val || typeof val !== "object" || Array.isArray(val)) continue;
		const { count: c, lastUsedAt: t } = val as Record<string, unknown>;
		const count = typeof c === "number" && Number.isFinite(c) ? Math.floor(c) : 0;
		if (count > 0 && typeof t === "string" && t.length > 0) entries.push([safeKey, { count, lastUsedAt: t }]);
	}
	if (entries.length > cap) {
		entries.sort((a, b) => b[1].lastUsedAt.localeCompare(a[1].lastUsedAt) || b[1].count - a[1].count);
		entries.length = cap;
	}
	return Object.fromEntries(entries);
}

export function parseUsageStatsSnapshot(
	raw: string,
	normalizeDaily: (rawDaily: unknown) => Record<string, UsageDailyBucket>,
	maxEntries = USAGE_STATS_MAX_ENTRIES,
): UsageStatsSnapshot {
	const rec = parseJsonObject(raw);
	if (!rec) return emptyUsageStatsSnapshot();
	const cap = normalizeUsageCap(maxEntries);
	return {
		version: 1,
		skills: normalizeUsageBucket(rec.skills, cap),
		mcp: normalizeUsageBucket(rec.mcp, cap),
		connectors: normalizeUsageBucket(rec.connectors, cap),
		plugins: normalizeUsageBucket(rec.plugins, cap),
		tools: normalizeUsageBucket(rec.tools, cap),
		ui: normalizeUsageBucket(rec.ui, cap),
		daily: normalizeDaily(rec.daily),
	};
}
