import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import type * as T from "../types";
import { NshHostError } from "../types";

export const USAGE_STATS_VERSION = 1 as const;
export const USAGE_STATS_MAX_ENTRIES = 500;
export type UsageCounter = { count: number; lastUsedAt: string };
export type UsageStatsSnapshot = { version: 1 } & Record<T.UsageCategory, Record<string, UsageCounter>>;
export type RecordUsageOptions = { filePath: string; now?: Date; maxEntries?: number };

const SAFE_KEY_RE = /^[a-zA-Z0-9._:@-]{1,80}$/;
const VALID_CATEGORIES = new Set<T.UsageCategory>(["skills", "tools", "ui"]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype", "."]);
const LOCK_STALE_MS = 5_000;
const LOCK_ATTEMPTS = 80;
const NOFOLLOW_FLAG = fs.constants.O_NOFOLLOW ?? 0;
const EXCL_WRITE = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW_FLAG;

const emptySnapshot = (): UsageStatsSnapshot => ({ version: 1, skills: {}, tools: {}, ui: {} });
const normalizeCap = (v?: number) =>
	typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : USAGE_STATS_MAX_ENTRIES;
export const usageStatsPath = (agentDir: string): string => join(agentDir, "drone", "usage-stats.json");
export const isUsageCategory = (raw: unknown): raw is T.UsageCategory =>
	typeof raw === "string" && VALID_CATEGORIES.has(raw as T.UsageCategory);

export function sanitizeUsageKey(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const s = raw.trim();
	return SAFE_KEY_RE.test(s) && !s.includes("..") && !RESERVED_KEYS.has(s) ? s : undefined;
}

function safeLstat(targetPath: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(targetPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function tryUnlink(targetPath: string): void {
	try {
		fs.unlinkSync(targetPath);
	} catch {
		// Best-effort cleanup on contended or already-removed file.
	}
}

function assertNoSymlink(targetPath: string, expected?: "file" | "dir"): void {
	const st = safeLstat(targetPath);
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

function normalizeBucket(raw: unknown, maxEntries: number): Record<string, UsageCounter> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const cap = normalizeCap(maxEntries);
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

export function readUsageStats(filePath: string, maxEntries = USAGE_STATS_MAX_ENTRIES): UsageStatsSnapshot {
	assertSafeTargetPath(filePath);
	let fd: number;
	try {
		fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return emptySnapshot();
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
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptySnapshot();
		const rec = parsed as Record<string, unknown>;
		const cap = normalizeCap(maxEntries);
		return {
			version: 1,
			skills: normalizeBucket(rec.skills, cap),
			tools: normalizeBucket(rec.tools, cap),
			ui: normalizeBucket(rec.ui, cap),
		};
	} catch {
		return emptySnapshot();
	}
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
				const cur = safeLstat(lockPath);
				if (cur?.isFile() && cur.dev === id.dev && cur.ino === id.ino) tryUnlink(lockPath);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const st = safeLstat(lockPath);
			if (st?.isSymbolicLink()) throw new Error(`Refusing symlinked usage-stats lock: ${lockPath}`);
			if (st && !st.isFile()) throw new Error(`Expected regular file for usage-stats lock: ${lockPath}`);
			if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) tryUnlink(lockPath);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
	}
	throw new Error(`Timed out acquiring usage-stats lock: ${lockPath}`);
}

function writeSnapshotAtomically(filePath: string, snapshot: UsageStatsSnapshot): void {
	const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	let createdTmp = false;
	try {
		const fd = fs.openSync(tmpPath, EXCL_WRITE, 0o600);
		createdTmp = true;
		try {
			fs.writeFileSync(fd, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
			if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
		} finally {
			fs.closeSync(fd);
		}
		assertSafeTargetPath(filePath);
		fs.renameSync(tmpPath, filePath);
		createdTmp = false;
	} finally {
		if (createdTmp) tryUnlink(tmpPath);
	}
}

function mutateUsageStats(
	filePath: string,
	maxEntries: number,
	mutator: (s: UsageStatsSnapshot) => void,
): UsageStatsSnapshot {
	assertSafeTargetPath(filePath);
	fs.mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	assertSafeTargetPath(filePath);
	return withFileLock(`${filePath}.lock`, () => {
		assertSafeTargetPath(filePath);
		const snapshot = readUsageStats(filePath, maxEntries);
		mutator(snapshot);
		writeSnapshotAtomically(filePath, snapshot);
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
	const cap = normalizeCap(options.maxEntries);
	return mutateUsageStats(options.filePath, cap, (snapshot) => {
		const bucket = snapshot[category];
		const prev = Object.hasOwn(bucket, safeKey) ? bucket[safeKey] : undefined;
		bucket[safeKey] = {
			count: (prev?.count ?? 0) + 1,
			lastUsedAt: (options.now ?? new Date()).toISOString(),
		};
		snapshot[category] = normalizeBucket(bucket, cap);
	});
}

const sortBucket = (bucket: Record<string, UsageCounter>): T.UsageCounterItem[] =>
	Object.entries(bucket)
		.map(([key, val]) => ({ key, count: val.count, lastUsedAt: val.lastUsedAt }))
		.sort(
			(a, b) => b.count - a.count || b.lastUsedAt.localeCompare(a.lastUsedAt) || a.key.localeCompare(b.key),
		);

function buildRecommendations(
	skills: readonly T.UsageCounterItem[],
	ui: readonly T.UsageCounterItem[],
	skillMap: Record<string, UsageCounter>,
	sampleCount: number,
	installed: readonly string[],
): T.UsageRecommendation[] {
	const recs: T.UsageRecommendation[] = [];
	const push = (items: readonly T.UsageCounterItem[], category: "skills" | "ui", label: string) => {
		for (const x of items.filter((i) => i.count >= 5).slice(0, 3)) {
			const reason = `${label}「${x.key}」已高频使用 ${x.count} 次，建议置顶或固定到常用区。`;
			recs.push({ kind: "promote", category, key: x.key, count: x.count, reason });
		}
	};
	push(skills, "skills", "技能");
	push(ui, "ui", "界面功能");
	if (sampleCount < 10) return recs;
	const seen = new Set<string>();
	for (const name of installed) {
		if (seen.size >= 5) break;
		if (!name || seen.has(name) || Object.hasOwn(skillMap, name)) continue;
		seen.add(name);
		const reason = `已安装技能「${name}」累计使用 0 次，可评估是否停用或精简以减少干扰。`;
		recs.push({ kind: "retire_candidate", category: "skills", key: name, count: 0, reason });
	}
	return recs;
}

export function buildUsageReport(
	snap: UsageStatsSnapshot,
	installed: readonly string[] = [],
): T.UsageStatsReport {
	const skills = sortBucket(snap.skills);
	const tools = sortBucket(snap.tools);
	const ui = sortBucket(snap.ui);
	const sum = (items: readonly T.UsageCounterItem[]) => items.reduce((a, b) => a + b.count, 0);
	const totals = { skills: sum(skills), tools: sum(tools), ui: sum(ui) };
	const updatedAt = [...skills, ...tools, ...ui].reduce<string | null>(
		(latest, item) => (!latest || item.lastUsedAt > latest ? item.lastUsedAt : latest),
		null,
	);
	const recommendations = buildRecommendations(
		skills,
		ui,
		snap.skills,
		totals.skills + totals.tools,
		installed,
	);
	return { version: 1, updatedAt, totals, skills, tools, ui, recommendations };
}

export function hydrateSkillsWithUsage(
	agentDir: string,
	entries: T.SkillCatalogEntry[],
): T.SkillCatalogEntry[] {
	let skillsBucket: Record<string, UsageCounter> = {};
	try {
		skillsBucket = readUsageStats(usageStatsPath(agentDir)).skills;
	} catch {
		// Degrade gracefully when usage stats are unreadable.
	}
	return entries.map((entry) => {
		const rec = Object.hasOwn(skillsBucket, entry.id) ? skillsBucket[entry.id] : undefined;
		return { ...entry, usageCount: rec?.count ?? 0, lastUsedAt: rec?.lastUsedAt ?? null };
	});
}

export function usageSettings(ctx: T.NshHostContext): Record<string, T.RpcHandler> {
	const filePath = usageStatsPath(ctx.agentDir);
	const installed = async () =>
		((await ctx.backend.sessions?.listSlashCommandsForCwd(ctx.defaultCwd).catch(() => [])) ?? []).flatMap(
			(c) => (c.skill?.name ? [c.skill.name] : []),
		);
	return {
		"settings.getUsageStats": async () => buildUsageReport(readUsageStats(filePath), await installed()),
		"settings.recordUsageEvent": async (raw): Promise<T.RecordUsageEventResult> => {
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new NshHostError("INVALID_ARGS", "Expected { category, key }");
			const { category, key } = raw as Record<string, unknown>;
			const safeKey = sanitizeUsageKey(key);
			if (!isUsageCategory(category) || !safeKey)
				throw new NshHostError("INVALID_ARGS", "Invalid usage event");
			const snapshot = recordUsageStat(category, safeKey, { filePath });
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
			const snapshot = mutateUsageStats(filePath, USAGE_STATS_MAX_ENTRIES, (snap) => {
				if (target === "all") Object.assign(snap, emptySnapshot());
				else snap[target] = {};
			});
			return buildUsageReport(snapshot, await installed());
		},
	};
}
