import { rmSync } from "node:fs";
import { join } from "node:path";
import { areSameProjectPathsSync } from "../../project/project-path";
import * as ActivityLog from "../../services/memory-activity-log";
import * as Conflicts from "../../services/memory-conflicts-store";
import {
	isSafeMemoryEntryFile,
	removeCoreProfileItemFallback,
	writeDemotedCoreProfileFile,
} from "../../services/memory-fallback-fs";
import type * as Nsh from "../types";
import { NshHostError } from "../types";
import { CORE_FILE, CORE_ID_RE, type LifecycleRuntime, layerDir } from "./memory-lifecycle";

const asObj = <T>(v: unknown): T => (v && typeof v === "object" ? v : {}) as T;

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
	if (row.targetId) {
		if (CORE_ID_RE.test(row.targetId)) {
			return {
				kind: "core",
				id: row.targetId,
				layer: targetLayer,
				...(resolvedRowCwd ? { projectCwd: resolvedRowCwd } : {}),
			};
		}
		const ref = rt.deps.decodeRefId(row.targetId);
		if (ref?.kind === "file" && isSafeMemoryEntryFile(ref.file)) {
			if (ref.layer !== targetLayer) {
				throw new NshHostError("INVALID_ARGS", `Activity target layer mismatch: ${activityId}`);
			}
			return {
				kind: "file",
				layer: targetLayer,
				file: ref.file,
				...(resolvedRowCwd ? { projectCwd: resolvedRowCwd } : {}),
			};
		}
	}
	const coreId = row.affectedFiles.find((f) => CORE_ID_RE.test(f));
	if (coreId) {
		return {
			kind: "core",
			id: coreId,
			layer: targetLayer,
			...(resolvedRowCwd ? { projectCwd: resolvedRowCwd } : {}),
		};
	}
	const file = row.affectedFiles.find((f) => isSafeMemoryEntryFile(f));
	if (!file) throw new NshHostError("INVALID_ARGS", `Activity has no lockable memory target: ${activityId}`);
	return {
		kind: "file",
		layer: targetLayer,
		file,
		...(resolvedRowCwd ? { projectCwd: resolvedRowCwd } : {}),
	};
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
	const lib = await rt.getPiCore();
	if (lib?.toggleMemoryLock) lib.toggleMemoryLock(rt.makeLoc(layer, targetCwd), file, locked);
	else Conflicts.toggleLayer1LockFallback(layerDir(rt.ctx.agentDir, layer, targetCwd), file, locked);
	rt.emitSync(layer, "lock", `${locked ? "加锁" : "解锁"}记忆 ${file}`, targetCwd);
}
