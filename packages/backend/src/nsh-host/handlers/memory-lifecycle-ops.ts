import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { areSameProjectPathsSync } from "../../project/project-path";
import * as ActivityLog from "../../services/memory-activity-log";
import * as Conflicts from "../../services/memory-conflicts-store";
import {
	hasLockedFrontmatter,
	isSafeMemoryEntryFile,
	removeCoreProfileItemFallback,
	writeDemotedCoreProfileFile,
} from "../../services/memory-fallback-fs";
import type * as Nsh from "../types";
import { NshHostError } from "../types";
import { CORE_FILE, CORE_ID_RE, type LifecycleRuntime, layerDir } from "./memory-lifecycle";

const asObj = <T>(v: unknown): T => (v && typeof v === "object" ? v : {}) as T;
const LOCK_CACHE_MAX = 512;
type MtimeEntry<V> = { readonly mtimeMs: number; readonly size: number; readonly value: V };
type LockStateCache = {
	readonly files: Map<string, MtimeEntry<boolean>>;
	readonly cores: Map<string, MtimeEntry<ReadonlyMap<string, boolean>>>;
};
const runtimeLockCaches = new WeakMap<LifecycleRuntime, LockStateCache>();
const getLockCache = (rt: LifecycleRuntime): LockStateCache => {
	let cache = runtimeLockCaches.get(rt);
	if (!cache) {
		cache = { files: new Map(), cores: new Map() };
		runtimeLockCaches.set(rt, cache);
	}
	return cache;
};
function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
	map.delete(key);
	if (map.size >= LOCK_CACHE_MAX) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}
export const invalidateCoreLockCache = (rt: LifecycleRuntime, dir: string): void => {
	runtimeLockCaches.get(rt)?.cores.delete(join(dir, CORE_FILE));
};
const invalidateFileLockCache = (rt: LifecycleRuntime, dir: string, file: string): void => {
	runtimeLockCaches.get(rt)?.files.delete(join(dir, file));
};
function statSafeRegularFile(
	dir: string,
	full: string,
): { readonly mtimeMs: number; readonly size: number } | "symlink" | "missing" {
	const dirSt = lstatSync(dir, { throwIfNoEntry: false });
	if (dirSt?.isSymbolicLink()) return "symlink";
	if (!dirSt?.isDirectory()) return "missing";
	const st = lstatSync(full, { throwIfNoEntry: false });
	if (st?.isSymbolicLink()) return "symlink";
	return st?.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : "missing";
}

export type ResolvedActivityLockTarget =
	| {
			readonly kind: "core";
			readonly id: string;
			readonly layer: "global" | "project";
			readonly projectCwd?: string;
	  }
	| {
			readonly kind: "file";
			readonly layer: "global" | "project";
			readonly file: string;
			readonly projectCwd?: string;
	  };

/** Resolves an `act_*` activityId strictly within its own `(layer, projectCwd)` scope. */
export async function resolveActivityLockTarget(
	rt: LifecycleRuntime,
	activityId: string,
	requestedCwd?: string,
): Promise<ResolvedActivityLockTarget> {
	const rows = ActivityLog.listMemoryActivity(rt.ctx.agentDir, {
		limit: ActivityLog.MAX_MEMORY_ACTIVITY_ENTRIES,
	});
	const row = rows.find((item) => item.activityId === activityId);
	if (!row) throw new NshHostError("NOT_FOUND", `Memory activity not found: ${activityId}`);
	if (row.layer === "project" && !row.projectCwd) {
		throw new NshHostError("INVALID_ARGS", `Project activity missing projectCwd: ${activityId}`);
	}
	let resolvedRowCwd: string | undefined;
	if (row.projectCwd) {
		if (!requestedCwd || !areSameProjectPathsSync(row.projectCwd, requestedCwd)) {
			throw new NshHostError("NOT_FOUND", `Memory activity not found in project: ${activityId}`);
		}
		resolvedRowCwd = await rt.deps.resolveMemoryCwd(rt.ctx, row.projectCwd);
	}
	const targetLayer: "global" | "project" = resolvedRowCwd ? "project" : "global";
	const scope = { layer: targetLayer, ...(resolvedRowCwd ? { projectCwd: resolvedRowCwd } : {}) };
	if (row.targetId) {
		if (CORE_ID_RE.test(row.targetId)) return { kind: "core", id: row.targetId, ...scope };
		const ref = rt.deps.decodeRefId(row.targetId);
		if (ref?.kind === "file" && isSafeMemoryEntryFile(ref.file)) {
			if (ref.layer !== targetLayer) {
				throw new NshHostError("INVALID_ARGS", `Activity target layer mismatch: ${activityId}`);
			}
			return { kind: "file", file: ref.file, ...scope };
		}
	}
	const coreId = row.affectedFiles.find((f) => CORE_ID_RE.test(f));
	if (coreId) return { kind: "core", id: coreId, ...scope };
	const file = row.affectedFiles.find((f) => isSafeMemoryEntryFile(f));
	if (!file) throw new NshHostError("INVALID_ARGS", `Activity has no lockable memory target: ${activityId}`);
	return { kind: "file", file, ...scope };
}

function removeCoreItemWithCompensation(
	rt: LifecycleRuntime,
	lib: Awaited<ReturnType<LifecycleRuntime["getPiCore"]>>,
	layer: "global" | "project",
	cwd: string | undefined,
	dir: string,
	id: string,
	targetPath: string,
): Omit<Nsh.CoreProfileItem, "layer" | "projectCwd"> | null {
	try {
		if (!lib?.removeCoreProfileItem) return removeCoreProfileItemFallback(dir, layer, id, cwd);
		try {
			return lib.removeCoreProfileItem(rt.makeLoc(layer, cwd), id, "user");
		} catch (err) {
			if ((err as { code?: unknown })?.code === "ITEM_NOT_FOUND") return null;
			throw err;
		}
	} catch (err) {
		rmSync(join(dir, targetPath), { force: true });
		throw err;
	}
}

/** Write-first demotion: writes unique Layer 1 file before removing Core Profile item, compensating on failure. */
export async function demoteCoreProfile(
	rt: LifecycleRuntime,
	raw: unknown,
): Promise<Nsh.DemoteCoreProfileResult> {
	const input = asObj<Nsh.DemoteCoreProfileInput>(raw);
	const id = String(input.id ?? "").trim();
	if (!CORE_ID_RE.test(id)) throw new NshHostError("INVALID_ARGS", `Invalid core profile id: ${id}`);
	if (input.scope !== undefined && input.scope !== "global" && input.scope !== "project") {
		throw new NshHostError("INVALID_ARGS", "scope must be 'global' or 'project'");
	}
	const projectCwd =
		input.scope === "project"
			? await rt.deps.resolveMemoryCwd(rt.ctx, input.projectCwd ?? rt.ctx.defaultCwd)
			: await rt.optCwd(input.projectCwd);
	const layers: readonly ("global" | "project")[] =
		input.scope === "project"
			? ["project"]
			: input.scope === "global"
				? ["global"]
				: projectCwd
					? ["project", "global"]
					: ["global"];
	const lib = await rt.getPiCore();
	for (const layer of layers) {
		const cwd = layer === "project" ? projectCwd : undefined;
		const dir = layerDir(rt.ctx.agentDir, layer, cwd);
		const items = lib?.readCoreProfile
			? lib.readCoreProfile(rt.makeLoc(layer, cwd)).items
			: Conflicts.readCoreProfileFallback(dir, layer, cwd);
		const existing = items.find((it) => it.id === id);
		if (!existing) continue;
		const targetPath = writeDemotedCoreProfileFile(dir, existing);
		const removed = removeCoreItemWithCompensation(rt, lib, layer, cwd, dir, id, targetPath);
		if (!removed) {
			rmSync(join(dir, targetPath), { force: true });
			continue;
		}
		invalidateCoreLockCache(rt, dir);
		invalidateFileLockCache(rt, dir, targetPath);
		const act = await ActivityLog.appendMemoryActivity(rt.ctx.agentDir, {
			layer: "core_profile",
			...(cwd ? { projectCwd: cwd } : {}),
			riskTier: "L1_AUTO",
			origin: "user_manual",
			action: "demote_core",
			summary: `降级核心画像：${removed.text.slice(0, 80)}`,
			targetId: rt.deps.encodeRefId({ kind: "file", layer, file: targetPath }),
			affectedFiles: [targetPath],
			memoryDir: dir,
		});
		rt.emitSync("core_profile", "update", `降级核心画像：${removed.text.slice(0, 60)}`, cwd, act.activityId);
		rt.syncVector(layer, CORE_FILE, null, cwd);
		rt.syncVector(layer, targetPath, removed.text, cwd);
		return { demoted: true, id: removed.id, targetPath };
	}
	throw new NshHostError("NOT_FOUND", `Core profile item not found: ${id}`);
}

export async function toggleCoreProfileLockById(
	rt: LifecycleRuntime,
	id: string,
	locked: boolean,
	updatedAt: string,
	projectCwd?: string,
	explicitLayer?: "global" | "project",
): Promise<void> {
	if (!CORE_ID_RE.test(id)) throw new NshHostError("INVALID_ARGS", `Invalid core profile id: ${id}`);
	if (explicitLayer === "project" && !projectCwd) {
		throw new NshHostError("INVALID_ARGS", `Project core profile lock requires projectCwd: ${id}`);
	}
	const layers: readonly ("global" | "project")[] = explicitLayer
		? [explicitLayer]
		: projectCwd
			? ["project", "global"]
			: ["global"];
	const lib = await rt.getPiCore();
	for (const layer of layers) {
		const cwd = layer === "project" ? projectCwd : undefined;
		const dir = layerDir(rt.ctx.agentDir, layer, cwd);
		let ok = false;
		if (!lib?.toggleCoreProfileLock)
			ok = Conflicts.toggleCoreProfileLockFallback(dir, layer, id, locked, updatedAt, cwd);
		else
			try {
				lib.toggleCoreProfileLock(rt.makeLoc(layer, cwd), id, locked);
				ok = true;
			} catch (err) {
				if ((err as { code?: unknown })?.code === "ITEM_NOT_FOUND") ok = false;
				else throw err;
			}
		if (ok) {
			invalidateCoreLockCache(rt, dir);
			rt.emitSync("core_profile", "lock", `${locked ? "加锁" : "解锁"}核心铁律 ${id}`, cwd);
			return;
		}
	}
	throw new NshHostError("NOT_FOUND", `Core profile item not found: ${id}`);
}

export async function toggleLayer1FileLock(
	rt: LifecycleRuntime,
	layer: "global" | "project",
	file: string,
	locked: boolean,
	projectCwd?: string,
): Promise<void> {
	if (!isSafeMemoryEntryFile(file))
		throw new NshHostError("INVALID_ARGS", `Unsupported Layer 1 memory file: ${file}`);
	const targetCwd =
		layer === "project" ? await rt.deps.resolveMemoryCwd(rt.ctx, projectCwd ?? rt.ctx.defaultCwd) : undefined;
	const dir = layerDir(rt.ctx.agentDir, layer, targetCwd);
	const lib = await rt.getPiCore();
	if (lib?.toggleMemoryLock) lib.toggleMemoryLock(rt.makeLoc(layer, targetCwd), file, locked);
	else Conflicts.toggleLayer1LockFallback(dir, file, locked);
	invalidateFileLockCache(rt, dir, file);
	rt.emitSync(layer, "lock", `${locked ? "加锁" : "解锁"}记忆 ${file}`, targetCwd);
}

function readSafeFileLocked(
	rt: LifecycleRuntime,
	dir: string,
	file: string,
	callCache: Map<string, boolean | undefined>,
): boolean | undefined {
	const full = join(dir, file);
	if (callCache.has(full)) return callCache.get(full);
	const filesCache = getLockCache(rt).files;
	const st = statSafeRegularFile(dir, full);
	if (typeof st === "string") {
		filesCache.delete(full);
		callCache.set(full, undefined);
		return undefined;
	}
	const cached = filesCache.get(full);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
		setBounded(filesCache, full, cached);
		callCache.set(full, cached.value);
		return cached.value;
	}
	try {
		const locked = hasLockedFrontmatter(readFileSync(full, "utf8"));
		setBounded(filesCache, full, { mtimeMs: st.mtimeMs, size: st.size, value: locked });
		callCache.set(full, locked);
		return locked;
	} catch {
		filesCache.delete(full);
		callCache.set(full, undefined);
		return undefined;
	}
}

function readSafeCoreLocks(
	rt: LifecycleRuntime,
	lib: Awaited<ReturnType<LifecycleRuntime["getPiCore"]>>,
	layer: "global" | "project",
	cwd: string | undefined,
): ReadonlyMap<string, boolean> {
	const coresCache = getLockCache(rt).cores;
	const dir = layerDir(rt.ctx.agentDir, layer, cwd);
	const corePath = join(dir, CORE_FILE);
	const st = statSafeRegularFile(dir, corePath);
	if (st === "symlink") {
		coresCache.delete(corePath);
		return new Map();
	}
	if (st !== "missing") {
		const cached = coresCache.get(corePath);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
			setBounded(coresCache, corePath, cached);
			return cached.value;
		}
		const items = lib?.readCoreProfile
			? lib.readCoreProfile(rt.makeLoc(layer, cwd)).items
			: Conflicts.readCoreProfileFallback(dir, layer, cwd);
		const locks = new Map(items.map((it) => [it.id, Boolean(it.locked)]));
		setBounded(coresCache, corePath, { mtimeMs: st.mtimeMs, size: st.size, value: locks });
		return locks;
	}
	coresCache.delete(corePath);
	const items = lib?.readCoreProfile ? lib.readCoreProfile(rt.makeLoc(layer, cwd)).items : [];
	return new Map(items.map((it) => [it.id, Boolean(it.locked)]));
}

function resolveRowLocked(
	rt: LifecycleRuntime,
	row: Nsh.MemoryActivityEntry,
	layer: "global" | "project",
	cwd: string | undefined,
	readCoreLock: (layer: "global" | "project", cwd: string | undefined, id: string) => boolean | undefined,
	fileCache: Map<string, boolean | undefined>,
): boolean | undefined {
	if (row.targetId && CORE_ID_RE.test(row.targetId)) return readCoreLock(layer, cwd, row.targetId);
	const ref = row.targetId ? rt.deps.decodeRefId(row.targetId) : null;
	if (ref?.kind === "file" && ref.layer === layer && isSafeMemoryEntryFile(ref.file)) {
		return readSafeFileLocked(rt, layerDir(rt.ctx.agentDir, layer, cwd), ref.file, fileCache);
	}
	const coreId = row.affectedFiles.find((f) => CORE_ID_RE.test(f));
	if (coreId) return readCoreLock(layer, cwd, coreId);
	const file = row.affectedFiles.find((f) => isSafeMemoryEntryFile(f));
	return file ? readSafeFileLocked(rt, layerDir(rt.ctx.agentDir, layer, cwd), file, fileCache) : undefined;
}

/** Resolves live `locked` state for each activity row from its target core-profile item or Layer 1 file. */
export async function enrichActivitiesWithLockState(
	rt: LifecycleRuntime,
	rows: readonly Nsh.MemoryActivityEntry[],
): Promise<Nsh.MemoryActivityEntry[]> {
	if (rows.length === 0) return [];
	const lib = await rt.getPiCore();
	const coreCache = new Map<string, ReadonlyMap<string, boolean>>();
	const fileCache = new Map<string, boolean | undefined>();
	const cwdCache = new Map<string, string | undefined>();
	const resolveRowCwd = async (raw?: string): Promise<string | undefined> => {
		if (!raw) return undefined;
		if (cwdCache.has(raw)) return cwdCache.get(raw);
		const resolved = await rt.optCwd(raw).catch(() => undefined);
		cwdCache.set(raw, resolved);
		return resolved;
	};
	const readCoreLock = (
		layer: "global" | "project",
		cwd: string | undefined,
		id: string,
	): boolean | undefined => {
		const key = `${layer}\0${cwd ?? ""}`;
		let map = coreCache.get(key);
		if (!map) {
			map = readSafeCoreLocks(rt, lib, layer, cwd);
			coreCache.set(key, map);
		}
		return map.get(id);
	};
	const out: Nsh.MemoryActivityEntry[] = [];
	for (const row of rows) {
		if (row.layer === "project" && !row.projectCwd) {
			out.push(row);
			continue;
		}
		const cwd = row.projectCwd ? await resolveRowCwd(row.projectCwd) : undefined;
		if (row.projectCwd && !cwd) {
			out.push(row);
			continue;
		}
		const layer: "global" | "project" = cwd ? "project" : "global";
		const locked = resolveRowLocked(rt, row, layer, cwd, readCoreLock, fileCache);
		out.push(typeof locked === "boolean" ? { ...row, locked } : row);
	}
	return out;
}
