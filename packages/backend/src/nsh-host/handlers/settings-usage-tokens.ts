import * as fs from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import type * as T from "../types";

export interface DailyTokenStats {
	tokens: number;
	requests: number;
	costUsd: number;
}

export interface SessionTokenUsageSummary {
	readonly daily: Record<string, DailyTokenStats>;
	readonly totals: T.UsageTokenTotals;
	readonly models: readonly T.UsageModelItem[];
}

type MutableCounts = { -readonly [K in keyof T.UsageTokenTotals]: T.UsageTokenTotals[K] };
type MutableModel = MutableCounts & { lastUsedAt: string };
interface ParsedFileUsage {
	daily: Map<string, DailyTokenStats>;
	models: Map<string, MutableModel>;
	totals: MutableCounts;
}
interface FileMeta {
	path: string;
	mtimeMs: number;
	size: number;
}

const MAX_SCAN_DEPTH = 4;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 2000;
const MAX_MODELS = 30;
const HEATMAP_DAYS = 371;
const DAY_MS = 86_400_000;
const NOFOLLOW_FLAG = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK_FLAG = fs.constants.O_NONBLOCK ?? 0;
const READ_SAFE_FLAGS = fs.constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG;

const fileCache = new Map<string, { mtimeMs: number; size: number; parsed: ParsedFileUsage }>();

export const roundUsd = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
export const emptyTokenTotals = (): MutableCounts => ({
	totalTokens: 0,
	inputTokens: 0,
	outputTokens: 0,
	cacheReadTokens: 0,
	requests: 0,
	costUsd: 0,
});
export const clearSessionTokenCache = (): void => {
	fileCache.clear();
};

const isObj = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v);
const nonNegInt = (v: unknown): number =>
	typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
const nonNegNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const trimStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

function parseTimestamp(raw: unknown): Date | undefined {
	if ((typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) && (typeof raw !== "string" || !raw))
		return undefined;
	const d = new Date(raw);
	const year = d.getUTCFullYear();
	return Number.isNaN(d.getTime()) || year < 1970 || year > 9999 ? undefined : d;
}

function addCounts(dst: MutableCounts, src: Readonly<MutableCounts>): void {
	dst.requests += src.requests;
	dst.totalTokens += src.totalTokens;
	dst.inputTokens += src.inputTokens;
	dst.outputTokens += src.outputTokens;
	dst.cacheReadTokens += src.cacheReadTokens;
	dst.costUsd += src.costUsd;
}

function extractModelKey(rec: Record<string, unknown>, msg: Record<string, unknown>): string {
	const provider = trimStr(msg.provider) ?? trimStr(rec.provider);
	const model = trimStr(msg.model) ?? trimStr(rec.model) ?? trimStr(rec.modelId);
	if (!model) return "unknown";
	return provider && !model.startsWith(`${provider}/`) ? `${provider}/${model}` : model;
}

function parseSessionLine(line: string, fallbackMs: number) {
	if (!line.startsWith("{")) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!isObj(parsed)) return undefined;
	const msg = parsed.type === "message" && isObj(parsed.message) ? parsed.message : parsed;
	if (msg.role !== "assistant" || !isObj(msg.usage)) return undefined;
	const u = msg.usage;
	const inputTokens = nonNegInt(u.input);
	const outputTokens = nonNegInt(u.output);
	const cacheReadTokens = nonNegInt(u.cacheRead);
	const cacheWrite = nonNegInt(u.cacheWrite);
	const rawTotal = nonNegInt(u.totalTokens);
	const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens + cacheReadTokens + cacheWrite;
	const costUsd =
		typeof u.cost === "number" ? nonNegNum(u.cost) : isObj(u.cost) ? nonNegNum(u.cost.total) : 0;
	if (totalTokens === 0 && costUsd === 0) return undefined;
	const dt =
		parseTimestamp(parsed.timestamp) ??
		parseTimestamp(msg.timestamp) ??
		parseTimestamp(fallbackMs) ??
		new Date(0);
	const iso = dt.toISOString();
	return {
		iso,
		day: iso.slice(0, 10),
		modelKey: extractModelKey(parsed, msg),
		counts: { requests: 1, totalTokens, inputTokens, outputTokens, cacheReadTokens, costUsd },
	};
}

function parseSessionJsonl(content: string, fallbackMs: number): ParsedFileUsage {
	const daily = new Map<string, DailyTokenStats>();
	const models = new Map<string, MutableModel>();
	const totals = emptyTokenTotals();
	for (const rawLine of content.split("\n")) {
		const hit = parseSessionLine(rawLine.trim(), fallbackMs);
		if (!hit) continue;
		const dayBucket = daily.get(hit.day) ?? { tokens: 0, requests: 0, costUsd: 0 };
		dayBucket.tokens += hit.counts.totalTokens;
		dayBucket.requests += 1;
		dayBucket.costUsd += hit.counts.costUsd;
		daily.set(hit.day, dayBucket);

		const existing = models.get(hit.modelKey);
		if (existing) {
			addCounts(existing, hit.counts);
			if (hit.iso > existing.lastUsedAt) existing.lastUsedAt = hit.iso;
		} else {
			models.set(hit.modelKey, { ...hit.counts, lastUsedAt: hit.iso });
		}
		addCounts(totals, hit.counts);
	}
	return { daily, models, totals };
}

function safeLstat(target: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(target);
	} catch {
		return undefined;
	}
}

function hasSymlinkAncestor(targetDir: string): boolean {
	const resolved = resolve(targetDir);
	const root = parse(resolved).root;
	for (let cur = resolved; cur !== root && dirname(cur) !== root; ) {
		const st = safeLstat(cur);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) return true;
		const next = dirname(cur);
		if (next === cur) break;
		cur = next;
	}
	return false;
}

function scanJsonlFiles(dir: string, depth: number, out: FileMeta[]): void {
	if (depth > MAX_SCAN_DEPTH) return;
	if (depth === 0 && hasSymlinkAncestor(dir)) return;
	const dirSt = safeLstat(dir);
	if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return;
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		const full = join(dir, name);
		const st = safeLstat(full);
		if (!st || st.isSymbolicLink()) continue;
		if (st.isDirectory()) scanJsonlFiles(full, depth + 1, out);
		else if (st.isFile() && name.endsWith(".jsonl") && st.size > 0 && st.size <= MAX_FILE_BYTES) {
			out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
		}
	}
}

function readCachedFile(file: FileMeta): ParsedFileUsage | undefined {
	const hit = fileCache.get(file.path);
	if (hit && hit.mtimeMs === file.mtimeMs && hit.size === file.size) return hit.parsed;
	let fd: number;
	try {
		fd = fs.openSync(file.path, READ_SAFE_FLAGS);
	} catch {
		return undefined;
	}
	let content: string;
	let st: fs.Stats;
	try {
		st = fs.fstatSync(fd);
		if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_BYTES) return undefined;
		content = fs.readFileSync(fd, "utf8");
	} catch {
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
	const parsed = parseSessionJsonl(content, st.mtimeMs);
	if (!fileCache.has(file.path) && fileCache.size >= MAX_CACHE_ENTRIES) {
		const oldest = fileCache.keys().next().value;
		if (oldest !== undefined) fileCache.delete(oldest);
	}
	fileCache.set(file.path, { mtimeMs: st.mtimeMs, size: st.size, parsed });
	return parsed;
}

export function readSessionTokenUsage(agentDir: string, now: Date = new Date()): SessionTokenUsageSummary {
	const files: FileMeta[] = [];
	scanJsonlFiles(join(agentDir, "sessions"), 0, files);
	const endMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	const windowStart = new Date(endMs - (HEATMAP_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
	const windowEnd = new Date(endMs).toISOString().slice(0, 10);

	const dailyMap = new Map<string, DailyTokenStats>();
	const modelsMap = new Map<string, MutableModel>();
	const totals = emptyTokenTotals();
	for (const file of files) {
		const parsed = readCachedFile(file);
		if (!parsed) continue;
		for (const [day, d] of parsed.daily) {
			if (day < windowStart || day > windowEnd) continue;
			const agg = dailyMap.get(day) ?? { tokens: 0, requests: 0, costUsd: 0 };
			agg.tokens += d.tokens;
			agg.requests += d.requests;
			agg.costUsd += d.costUsd;
			dailyMap.set(day, agg);
		}
		for (const [key, m] of parsed.models) {
			const agg = modelsMap.get(key);
			if (agg) {
				addCounts(agg, m);
				if (m.lastUsedAt > agg.lastUsedAt) agg.lastUsedAt = m.lastUsedAt;
			} else {
				modelsMap.set(key, { ...m });
			}
		}
		addCounts(totals, parsed.totals);
	}
	const daily: Record<string, DailyTokenStats> = {};
	for (const [day, d] of dailyMap) daily[day] = { ...d, costUsd: roundUsd(d.costUsd) };
	const modelList: T.UsageModelItem[] = Array.from(modelsMap.entries())
		.map(([key, m]) => ({ key, ...m, costUsd: roundUsd(m.costUsd) }))
		.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || a.key.localeCompare(b.key))
		.slice(0, MAX_MODELS);
	return { daily, totals: { ...totals, costUsd: roundUsd(totals.costUsd) }, models: modelList };
}
