import * as fs from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import type * as T from "../types";
import {
	aggregateBentoUsage,
	type BentoUsageAggregation,
	type DailyTokenStats,
} from "./settings-usage-bento";
import {
	emptyTokenTotals,
	type ParsedSessionFile,
	parseSessionFileDetail,
	roundUsd,
} from "./settings-usage-parse";

export { type DailyTokenStats, emptyTokenTotals, roundUsd };

export type SessionTokenUsageSummary = BentoUsageAggregation;

export interface ReadSessionUsageOptions {
	readonly range?: T.UsageStatsRange;
	readonly date?: string | null;
	readonly archivedIds?: ReadonlySet<string>;
	readonly projectNamesByCwd?: ReadonlyMap<string, string>;
}

interface FileMeta {
	path: string;
	mtimeMs: number;
	ctimeMs: number;
	size: number;
	ino: number;
}

const MAX_SCAN_DEPTH = 4;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 2000;
const HEATMAP_DAYS = 371;
const NOFOLLOW_FLAG = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK_FLAG = fs.constants.O_NONBLOCK ?? 0;
const READ_SAFE_FLAGS = fs.constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG;

const fileCache = new Map<
	string,
	{ mtimeMs: number; ctimeMs: number; size: number; ino: number; parsed: ParsedSessionFile }
>();
const cacheStats = { diskReads: 0 };
const EMPTY_ARCHIVED = new Set<string>();
const EMPTY_PROJECTS = new Map<string, string>();

export const clearSessionTokenCache = (): void => {
	fileCache.clear();
	cacheStats.diskReads = 0;
};

export const getSessionTokenDiskReads = (): number => cacheStats.diskReads;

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
			out.push({ path: full, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino });
		}
	}
}

function readCachedFile(file: FileMeta): ParsedSessionFile | undefined {
	const hit = fileCache.get(file.path);
	if (
		hit &&
		hit.mtimeMs === file.mtimeMs &&
		hit.ctimeMs === file.ctimeMs &&
		hit.size === file.size &&
		hit.ino === file.ino
	) {
		fileCache.delete(file.path);
		fileCache.set(file.path, hit);
		return hit.parsed;
	}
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
		cacheStats.diskReads += 1;
	} catch {
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
	const parsed = parseSessionFileDetail(content, st.mtimeMs, file.path);
	if (!fileCache.has(file.path) && fileCache.size >= MAX_CACHE_ENTRIES) {
		const oldest = fileCache.keys().next().value;
		if (oldest !== undefined) fileCache.delete(oldest);
	}
	fileCache.set(file.path, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino, parsed });
	return parsed;
}

export function readSessionTokenUsage(
	agentDir: string,
	now: Date = new Date(),
	options: ReadSessionUsageOptions = {},
): SessionTokenUsageSummary {
	const files: FileMeta[] = [];
	scanJsonlFiles(join(agentDir, "sessions"), 0, files);
	const parsedFiles: ParsedSessionFile[] = [];
	for (const file of files) {
		const parsed = readCachedFile(file);
		if (parsed) parsedFiles.push(parsed);
	}
	return aggregateBentoUsage(parsedFiles, {
		now,
		range: options.range ?? "all",
		selectedDate: options.date ?? null,
		heatmapDays: HEATMAP_DAYS,
		archivedIds: options.archivedIds ?? EMPTY_ARCHIVED,
		projectNamesByCwd: options.projectNamesByCwd ?? EMPTY_PROJECTS,
	});
}
