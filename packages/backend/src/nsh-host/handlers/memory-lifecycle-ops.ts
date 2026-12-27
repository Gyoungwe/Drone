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
	| { readonly kind: "core"; readonly id: string; readonly projectCwd?: string }
	| {
			readonly kind: "file";
			readonly layer: "global" | "project";
			readonly file: string;
			readonly projectCwd?: string;
	  };

/** Resolves an `act_*` activityId to its lockable Core Profile ID or Layer 1 memory file. */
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
	if (requestedCwd && row.projectCwd && !areSameProjectPathsSync(row.projectCwd, requestedCwd)) {
		throw new NshHostError("NOT_FOUND", `Memory activity not found in project: ${activityId}`);
	}
	const resolvedRowCwd = row.projectCwd ? await rt.deps.resolveMemoryCwd(rt.ctx, row.projectCwd) : undefined;
	const targetCwd = resolvedRowCwd ?? requestedCwd;
	if (row.targetId) {
		if (CORE_ID_RE.test(row.targetId)) {
			return { kind: "core", id: row.targetId, ...(targetCwd ? { projectCwd: targetCwd } : {}) };
		}
		const ref = rt.deps.decodeRefId(row.targetId);
		if (ref?.kind === "file" && isSafeMemoryEntryFile(ref.file)) {
			return {
				kind: "file",
				layer: ref.layer,
				file: ref.file,
				...(ref.layer === "project" && targetCwd ? { projectCwd: targetCwd } : {}),
			};
		}
	}
	const coreId = row.affectedFiles.find((f) => CORE_ID_RE.test(f));
	if (coreId) return { kind: "core", id: coreId, ...(targetCwd ? { projectCwd: targetCwd } : {}) };
	const file = row.affectedFiles.find((f) => isSafeMemoryEntryFile(f));
	if (!file) throw new NshHostError("INVALID_ARGS", `Activity has no lockable memory target: ${activityId}`);
	const layer: "global" | "project" = row.layer === "project" || resolvedRowCwd ? "project" : "global";
	return {
		kind: "file",
		layer,
		file,
		...(layer === "project" && targetCwd ? { projectCwd: targetCwd } : {}),
	};
}

/** Removes a Core Profile item and demotes its body to Layer 1 `user_demoted_<id>.md`. */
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
		let removed: Omit<Nsh.CoreProfileItem, "layer" | "projectCwd"> | null = null;
		if (lib?.removeCoreProfileItem) {
			try {
				removed = lib.removeCoreProfileItem(rt.makeLoc(layer, cwd), id, "user");
			} catch (err) {
				if ((err as { code?: unknown })?.code === "SYMLINK_REFUSED") throw err;
				removed = null;
			}
		} else {
			removed = removeCoreProfileItemFallback(dir, layer, id, cwd);
		}
		if (!removed) continue;
		const targetPath = writeDemotedCoreProfileFile(dir, removed);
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
): Promise<void> {
	if (!CORE_ID_RE.test(id)) throw new NshHostError("INVALID_ARGS", `Invalid core profile id: ${id}`);
	const lib = await rt.getPiCore();
	for (const layer of projectCwd ? (["project", "global"] as const) : (["global"] as const)) {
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
				if ((err as { code?: unknown })?.code === "SYMLINK_REFUSED") throw err;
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
