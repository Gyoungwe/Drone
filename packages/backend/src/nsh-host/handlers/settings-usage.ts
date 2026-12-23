import * as fs from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import {
	isUsageCategory,
	normalizeUsageBucket,
	normalizeUsageCap,
	parseUsageStatsSnapshot,
	sanitizeUsageKey,
	USAGE_STATS_MAX_ENTRIES,
	USAGE_STATS_VERSION,
} from "@gyoungwe/drone-contracts";
import { atomicWriteFileSync } from "../../atomic-write";
import { readBundledExtensions } from "../../extensions/bundled";
import { loadBundledPiCoreLibrary } from "../../extensions/pi-core-library";
import { lstatSyncOrNull } from "../../fs-helpers";
import { mcpSettings } from "../../session-engine/mcp-settings";
import type * as T from "../types";
import { NshHostError } from "../types";
import { candidates, cleanup } from "./settings-usage-cleanup";
import {
	buildUsageReport,
	emptyUsageSnapshot,
	type InstalledUsageCatalog,
	incrementDailyBucket,
	isValidDateKey,
	normalizeDaily,
	resetDailyCategory,
	type UsageStatsSnapshot,
} from "./settings-usage-heatmap";
import { type ReadSessionUsageOptions, readSessionTokenUsage } from "./settings-usage-tokens";

export {
	buildUsageHeatmap,
	buildUsageReport,
	DAILY_RETENTION_DAYS,
	HEATMAP_DAYS,
	type InstalledUsageCatalog,
	USAGE_CATEGORIES,
	type UsageCounter,
	type UsageDailyBucket,
	type UsageStatsSnapshot,
} from "./settings-usage-heatmap";
export { isUsageCategory, sanitizeUsageKey, USAGE_STATS_MAX_ENTRIES, USAGE_STATS_VERSION };

export type RecordUsageOptions = { filePath: string; now?: Date; maxEntries?: number };

const LOCK_STALE_MS = 5_000;
const LOCK_ATTEMPTS = 80;
const NOFOLLOW_FLAG = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK_FLAG = fs.constants.O_NONBLOCK ?? 0;
const READ_SAFE_FLAGS = fs.constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG;
const EXCL_WRITE = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW_FLAG;

export const usageStatsPath = (agentDir: string): string => join(agentDir, "drone", "usage-stats.json");

function tryUnlink(targetPath: string): void {
	try {
		fs.unlinkSync(targetPath);
	} catch {
		// Best-effort cleanup on contended or already-removed file.
	}
}

function assertNoSymlink(targetPath: string, expected?: "file" | "dir"): void {
	const st = lstatSyncOrNull(targetPath);
	if (!st) return;
	if (st.isSymbolicLink()) throw new Error(`Refusing symlinked usage-stats path: ${targetPath}`);
	if (expected === "dir" && !st.isDirectory()) throw new Error(`Expected directory: ${targetPath}`);
	if (expected === "file" && !st.isFile()) throw new Error(`Expected regular file: ${targetPath}`);
}

function assertSafeTargetPath(filePath: string): void {
	const resolved = resolve(filePath);
	const root = parse(resolved).root;
	const dir = dirname(resolved);
	assertNoSymlink(dir, "dir");
	for (let cur = dirname(dir); cur !== root && dirname(cur) !== root; ) {
		assertNoSymlink(cur, "dir");
		const next = dirname(cur);
		if (next === cur) break;
		cur = next;
	}
	assertNoSymlink(resolved, "file");
}

export function readUsageStats(
	filePath: string,
	maxEntries = USAGE_STATS_MAX_ENTRIES,
	now: Date = new Date(),
): UsageStatsSnapshot {
	assertSafeTargetPath(filePath);
	let fd: number;
	try {
		fd = fs.openSync(filePath, READ_SAFE_FLAGS);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return emptyUsageSnapshot();
		if (code === "ELOOP") throw new Error(`Refusing symlinked usage-stats path: ${filePath}`);
		throw error;
	}
	let raw: string;
	try {
		if (!fs.fstatSync(fd).isFile()) throw new Error(`Expected regular file: ${filePath}`);
		raw = fs.readFileSync(fd, "utf8");
	} finally {
		fs.closeSync(fd);
	}
	return parseUsageStatsSnapshot(raw, (rawDaily) => normalizeDaily(rawDaily, now), maxEntries);
}

function withFileLock<T>(lockPath: string, fn: () => T): T {
	for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
		try {
			const fd = fs.openSync(lockPath, EXCL_WRITE, 0o600);
			let id: fs.Stats;
			try {
				id = fs.fstatSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			try {
				return fn();
			} finally {
				const cur = lstatSyncOrNull(lockPath);
				if (cur?.isFile() && cur.dev === id.dev && cur.ino === id.ino) tryUnlink(lockPath);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const st = lstatSyncOrNull(lockPath);
			if (st?.isSymbolicLink()) throw new Error(`Refusing symlinked usage-stats lock: ${lockPath}`);
			if (st && !st.isFile()) throw new Error(`Expected regular file for usage-stats lock: ${lockPath}`);
			if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) tryUnlink(lockPath);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
	}
	throw new Error(`Timed out acquiring usage-stats lock: ${lockPath}`);
}

function mutateUsageStats(
	filePath: string,
	maxEntries: number,
	now: Date,
	mutator: (s: UsageStatsSnapshot) => void,
): UsageStatsSnapshot {
	assertSafeTargetPath(filePath);
	fs.mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	assertSafeTargetPath(filePath);
	return withFileLock(`${filePath}.lock`, () => {
		assertSafeTargetPath(filePath);
		const snapshot = readUsageStats(filePath, maxEntries, now);
		mutator(snapshot);
		atomicWriteFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`, {
			mode: 0o600,
			mkdir: false,
			beforeCommit: () => assertSafeTargetPath(filePath),
		});
		return snapshot;
	});
}

export function recordUsageStat(
	category: T.UsageCategory,
	name: string,
	options: RecordUsageOptions,
): UsageStatsSnapshot {
	if (!isUsageCategory(category)) throw new NshHostError("INVALID_ARGS", "Invalid usage category");
	const safeKey = sanitizeUsageKey(name);
	if (!safeKey) throw new NshHostError("INVALID_ARGS", "Invalid usage key");
	const cap = normalizeUsageCap(options.maxEntries);
	const now = options.now ?? new Date();
	return mutateUsageStats(options.filePath, cap, now, (snapshot) => {
		const bucket = snapshot[category];
		const prev = Object.hasOwn(bucket, safeKey) ? bucket[safeKey] : undefined;
		bucket[safeKey] = {
			count: (prev?.count ?? 0) + 1,
			lastUsedAt: now.toISOString(),
		};
		snapshot[category] = normalizeUsageBucket(bucket, cap);
		snapshot.daily = incrementDailyBucket(snapshot.daily, category, now);
	});
}

export function readUsageStatsSafe(agentDir: string): UsageStatsSnapshot {
	try {
		return readUsageStats(usageStatsPath(agentDir));
	} catch {
		return emptyUsageSnapshot();
	}
}

export function hydrateSkillsWithUsage(
	agentDir: string,
	entries: T.SkillCatalogEntry[],
): T.SkillCatalogEntry[] {
	const skillsBucket = readUsageStatsSafe(agentDir).skills;
	return entries.map((entry) => {
		const rec = Object.hasOwn(skillsBucket, entry.id) ? skillsBucket[entry.id] : undefined;
		return { ...entry, usageCount: rec?.count ?? 0, lastUsedAt: rec?.lastUsedAt ?? null };
	});
}

async function readInstalledCatalog(ctx: T.NshHostContext): Promise<InstalledUsageCatalog> {
	const skills = (
		(await ctx.backend.sessions?.listSlashCommandsForCwd(ctx.defaultCwd).catch(() => [])) ?? []
	).flatMap((c) => (c.skill?.name ? [c.skill.name] : []));
	let mcp: string[] = [];
	try {
		mcp = mcpSettings(ctx.agentDir)
			.list()
			.map((s) => s.name);
	} catch {
		mcp = [];
	}
	let builtinPlugins: string[] = [];
	try {
		builtinPlugins = readBundledExtensions(ctx.extensionRoots ?? [])
			.filter((ext) => ext.key !== "drone-harness")
			.map((ext) => ext.name);
	} catch {
		builtinPlugins = [];
	}
	const localPlugins = ((await ctx.backend.packages?.listPluginSources?.().catch(() => [])) ?? []).map(
		(r) => r.packageName,
	);
	return { skills, mcp, plugins: [...builtinPlugins, ...localPlugins] };
}

const VALID_RANGES = new Set<T.UsageStatsRange>(["7d", "30d", "all"]);

function parseUsageQuery(raw: unknown): { range: T.UsageStatsRange; date: string | null } {
	if (raw === undefined || raw === null) return { range: "all", date: null };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_ARGS", "Expected { range?, date? }");
	}
	const rec = raw as Record<string, unknown>;
	let range: T.UsageStatsRange = "all";
	if (rec.range !== undefined && rec.range !== null) {
		if (typeof rec.range !== "string" || !VALID_RANGES.has(rec.range as T.UsageStatsRange)) {
			throw new NshHostError("INVALID_ARGS", "Invalid usage range");
		}
		range = rec.range as T.UsageStatsRange;
	}
	let date: string | null = null;
	if (rec.date !== undefined && rec.date !== null && rec.date !== "") {
		if (typeof rec.date !== "string" || !isValidDateKey(rec.date)) {
			throw new NshHostError("INVALID_ARGS", "Invalid usage date");
		}
		date = rec.date;
	}
	return { range, date };
}

const MAX_PROJECTS_BYTES = 2 * 1024 * 1024;

function readRegisteredProjectNames(agentDir: string): ReadonlyMap<string, string> {
	const out = new Map<string, string>();
	const projectsPath = join(agentDir, "drone", "nsh", "projects.json");
	let fd: number;
	try {
		assertSafeTargetPath(projectsPath);
		fd = fs.openSync(projectsPath, READ_SAFE_FLAGS);
	} catch {
		return out;
	}
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size === 0 || st.size > MAX_PROJECTS_BYTES) return out;
		const parsed: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
		if (!Array.isArray(parsed)) return out;
		for (const row of parsed) {
			if (!row || typeof row !== "object") continue;
			const rec = row as Record<string, unknown>;
			if (typeof rec.cwd === "string" && typeof rec.name === "string" && rec.cwd.trim() && rec.name.trim()) {
				const trimmed = rec.cwd.trim();
				out.set(trimmed.replace(/[/\\]+$/, "") || trimmed, rec.name.trim());
			}
		}
	} catch {
		// Degrade gracefully on malformed projects.json.
	} finally {
		fs.closeSync(fd);
	}
	return out;
}

export function usageSettings(ctx: T.NshHostContext): Record<string, T.RpcHandler> {
	const filePath = usageStatsPath(ctx.agentDir);
	const readStats = async (maxEntries = USAGE_STATS_MAX_ENTRIES, now: Date = new Date()) => {
		const lib = await loadBundledPiCoreLibrary(ctx.extensionRoots);
		return lib?.readUsageStats
			? lib.readUsageStats(filePath, maxEntries, now)
			: readUsageStats(filePath, maxEntries, now);
	};
	const readTokensSafe = async (now: Date, opts: Pick<ReadSessionUsageOptions, "range" | "date"> = {}) => {
		try {
			const archivedList = (await ctx.backend.sessions?.listArchivedSessionIds?.().catch(() => [])) ?? [];
			return readSessionTokenUsage(ctx.agentDir, now, {
				...opts,
				archivedIds: new Set(archivedList),
				projectNamesByCwd: readRegisteredProjectNames(ctx.agentDir),
			});
		} catch {
			return undefined;
		}
	};
	return {
		"settings.cleanupIdleCapability": async (raw) => cleanup(ctx, raw, await readStats()),
		"settings.getUsageStats": async (raw) => {
			const query = parseUsageQuery(raw);
			const now = new Date();
			const stats = await readStats(USAGE_STATS_MAX_ENTRIES, now);
			const report = buildUsageReport(
				stats,
				await readInstalledCatalog(ctx),
				now,
				await readTokensSafe(now, query),
			);
			return { ...report, cleanupCandidates: await candidates(ctx, stats) };
		},
		"settings.recordUsageEvent": async (raw): Promise<T.RecordUsageEventResult> => {
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new NshHostError("INVALID_ARGS", "Expected { category, key }");
			const { category, key } = raw as Record<string, unknown>;
			const safeKey = sanitizeUsageKey(key);
			if (!isUsageCategory(category) || !safeKey)
				throw new NshHostError("INVALID_ARGS", "Invalid usage event");
			const lib = await loadBundledPiCoreLibrary(ctx.extensionRoots);
			const snapshot = lib?.recordUsageStat
				? lib.recordUsageStat(category, safeKey, { filePath })
				: recordUsageStat(category, safeKey, { filePath });
			const entry = Object.hasOwn(snapshot[category], safeKey) ? snapshot[category][safeKey] : undefined;
			if (!entry) throw new Error("Usage event write verification failed");
			return { ok: true, category, key: safeKey, count: entry.count, lastUsedAt: entry.lastUsedAt };
		},
		"settings.resetUsageStats": async (raw) => {
			if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw)))
				throw new NshHostError("INVALID_ARGS", "Expected { category? }");
			const cat = raw ? (raw as Record<string, unknown>).category : undefined;
			if (cat !== undefined && cat !== "all" && !isUsageCategory(cat))
				throw new NshHostError("INVALID_ARGS", "Invalid reset usage category");
			const target = (cat as T.UsageCategory | "all" | undefined) ?? "all";
			const now = new Date();
			const lib = await loadBundledPiCoreLibrary(ctx.extensionRoots);
			const snapshot = lib?.resetUsageStats
				? lib.resetUsageStats(target, { filePath, now })
				: mutateUsageStats(filePath, USAGE_STATS_MAX_ENTRIES, now, (snap) => {
						if (target === "all") Object.assign(snap, emptyUsageSnapshot());
						else {
							snap[target] = {};
							resetDailyCategory(snap.daily, target);
						}
					});
			return buildUsageReport(snapshot, await readInstalledCatalog(ctx), now, await readTokensSafe(now));
		},
	};
}
