import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryEntryRef } from "@drone/shared";
import { containsSecretOrUnsafeContent } from "../../extensions/ask-user-memory-proposal";
import { createOwnedVectorCacheGetter } from "../../extensions/memory-host-bridges";
import { loadBundledPiCoreLibrary, type PiCoreLibrary } from "../../extensions/pi-core-library";
import * as ActivityLog from "../../services/memory-activity-log";
import * as Conflicts from "../../services/memory-conflicts-store";
import {
	formatArchiveExcerpt,
	isSafeMemoryEntryFile,
	MemoryFsError,
	validateCoreProfileInput,
} from "../../services/memory-fallback-fs";
import { resolveGlobalMemoryDir } from "../../services/memory-global-dir";
import * as SyncBus from "../../services/memory-sync-bus";
import { hashMemoryProjectPath, type MemoryVectorCache } from "../../services/memory-vector-cache";
import type * as Nsh from "../types";
import { NshHostError } from "../types";
import {
	demoteCoreProfile,
	enrichActivitiesWithLockState,
	invalidateCoreLockCache,
	resolveActivityLockTarget,
	toggleCoreProfileLockById,
	toggleLayer1FileLock,
} from "./memory-lifecycle-ops";

export const CORE_FILE = "core-profile.md";
const CORE_MAX_GLOBAL = 30;
export const CORE_ID_RE = /^cp_[0-9a-f]{8}$/u;
const asObj = <T>(v: unknown): T => (v && typeof v === "object" ? v : {}) as T;
type CoreLoc = { layer: "global" | "project"; projectPath?: string; globalDir?: string };
type PiCoreLifecycleApi = Partial<PiCoreLibrary>;
export interface MemoryLifecycleDeps {
	readonly resolveMemoryCwd: (ctx: Nsh.NshHostContext, rawPath: unknown) => Promise<string>;
	readonly decodeRefId: (id: string) => MemoryEntryRef | null;
	readonly encodeRefId: (ref: MemoryEntryRef) => string;
	readonly upsert: (ctx: Nsh.NshHostContext, rawItem: unknown) => Promise<Nsh.MemoryItem>;
	readonly syncBus?: SyncBus.MemorySyncBus;
	readonly vectorCache?: MemoryVectorCache;
	readonly getVectorCache?: (createIfMissing?: boolean) => MemoryVectorCache | undefined;
	readonly loadPiCore?: () => Promise<PiCoreLifecycleApi | undefined>;
}
export type LifecycleRuntime = ReturnType<typeof makeLifecycleRuntime>;
export const layerDir = (agentDir: string, layer: "global" | "project", cwd?: string) =>
	layer === "project" && cwd ? join(cwd, ".pi", "pi-core", "memory") : resolveGlobalMemoryDir({ agentDir });
const mapError = (err: unknown): never => {
	if (err instanceof NshHostError) throw err;
	const code =
		err instanceof ActivityLog.MemoryActivityError ||
		err instanceof Conflicts.MemoryConflictError ||
		err instanceof MemoryFsError
			? err.code
			: typeof (err as { code?: unknown })?.code === "string"
				? String((err as { code: string }).code)
				: "INTERNAL_ERROR";
	throw new NshHostError(code, err instanceof Error ? err.message : String(err));
};
const wrap = <T>(fn: () => Promise<T>) => fn().catch(mapError);
export const piCoreUnavailable = () =>
	new NshHostError("SERVICE_UNAVAILABLE", "Memory library (@gyoungwe/pi-core) is not available");
async function readCore(rt: LifecycleRuntime, layer: "global" | "project", cwd?: string) {
	const lib = await rt.getPiCore();
	if (!lib?.readCoreProfile) throw piCoreUnavailable();
	const tag = layer === "project" && cwd ? { layer, projectCwd: cwd } : { layer };
	return lib.readCoreProfile(rt.makeLoc(layer, cwd)).items.map((it) => ({ ...it, ...tag }));
}
async function upsertCore(rt: LifecycleRuntime, input: Nsh.UpsertCoreProfileInput) {
	const { layer, category, text } = validateCoreProfileInput(input, containsSecretOrUnsafeContent);
	const cwd =
		layer === "project"
			? await rt.deps.resolveMemoryCwd(rt.ctx, input.projectCwd ?? rt.ctx.defaultCwd)
			: undefined;
	const lib = await rt.getPiCore();
	if (!lib?.upsertCoreProfile || !lib.readCoreProfile) throw piCoreUnavailable();
	if (lib.validateMemoryWrite) {
		const guard = lib.validateMemoryWrite({ name: category, body: text });
		if (!guard.ok) throw new NshHostError("INVALID_ARGS", guard.reason ?? "Unsafe core profile content");
	}
	if (input.id) {
		const current = (await readCore(rt, layer, cwd)).find((it) => it.id === input.id);
		if (current?.locked === true && current.text !== text && input.confirmLockedOverwrite !== true) {
			throw new NshHostError(
				"LOCKED_ITEM",
				`Core profile item ${current.id} is locked; unlock it or pass confirmLockedOverwrite: true`,
			);
		}
	}
	const dir = layerDir(rt.ctx.agentDir, layer, cwd);
	const res = lib.upsertCoreProfile(
		rt.makeLoc(layer, cwd),
		{ id: input.id, category, text, locked: input.locked, origin: "user_manual" },
		{ actor: "user" },
	);
	invalidateCoreLockCache(rt, dir);
	const saved: Nsh.CoreProfileItem = { ...res.item, layer, ...(cwd ? { projectCwd: cwd } : {}) };
	const demoted = res.demoted;
	const [act, rawSummary] = [
		await ActivityLog.appendMemoryActivity(rt.ctx.agentDir, {
			layer: "core_profile",
			...(cwd ? { projectCwd: cwd } : {}),
			riskTier: demoted ? "L2_AUTO_ARCHIVE" : "L1_AUTO",
			origin: "user_manual",
			action: demoted ? "demote_core" : "promote_core",
			summary: `核心画像：${saved.text.slice(0, 80)}`,
			targetId: saved.id,
			affectedFiles: demoted ? [CORE_FILE, demoted.file] : [CORE_FILE],
			archiveIds: demoted ? [demoted.archiveId] : [],
		}),
		`核心画像更新：${saved.text.slice(0, 60)}`,
	];
	rt.emitSync("core_profile", "update", rawSummary, cwd, act.activityId);
	rt.syncVector(layer, CORE_FILE, saved.text, cwd);
	if (demoted) rt.syncVector(layer, demoted.file, null, cwd);
	return saved;
}
async function toggleLock(rt: LifecycleRuntime, raw: unknown): Promise<Nsh.ToggleMemoryLockResult> {
	const { id: rawId, locked, projectCwd: rawCwd } = asObj<Nsh.ToggleMemoryLockInput>(raw);
	const id = String(rawId ?? "").trim();
	if (!id || typeof locked !== "boolean")
		throw new NshHostError("INVALID_ARGS", "id and boolean locked are required");
	const [projectCwd, updatedAt] = [await rt.optCwd(rawCwd), new Date().toISOString()];
	if (id.startsWith("act_")) {
		const target = await resolveActivityLockTarget(rt, id, projectCwd);
		if (target.kind === "core")
			await toggleCoreProfileLockById(rt, target.id, locked, target.projectCwd, target.layer);
		else await toggleLayer1FileLock(rt, target.layer, target.file, locked, target.projectCwd);
		return { id, locked, updatedAt };
	}
	if (id.startsWith("cp_")) {
		await toggleCoreProfileLockById(rt, id, locked, projectCwd);
		return { id, locked, updatedAt };
	}
	const ref = rt.deps.decodeRefId(id);
	if (ref?.kind !== "file" || !isSafeMemoryEntryFile(ref.file))
		throw new NshHostError("INVALID_ARGS", `Unsupported lock id: ${id}`);
	await toggleLayer1FileLock(rt, ref.layer, ref.file, locked, projectCwd);
	return { id, locked, updatedAt };
}
async function listArchive(rt: LifecycleRuntime, raw: unknown): Promise<Nsh.MemoryArchiveEntry[]> {
	const input = asObj<Nsh.ListMemoryArchiveInput>(raw);
	const limit =
		typeof input.limit === "number" && input.limit > 0 ? Math.min(Math.floor(input.limit), 200) : 50;
	const lib = await rt.getPiCore();
	if (!lib?.listArchiveEntries) throw piCoreUnavailable();
	const out: Nsh.MemoryArchiveEntry[] = [];
	const add = (layer: "global" | "project", cwd?: string) => {
		const dir = layerDir(rt.ctx.agentDir, layer, cwd);
		for (const r of lib.listArchiveEntries?.(dir, { limit }) ?? []) {
			const { projectCwd: _drop, ...rest } = r as Nsh.MemoryArchiveEntry;
			const excerpt = formatArchiveExcerpt(rest.originalContent ?? "");
			out.push({
				...rest,
				...(excerpt ? { excerpt } : {}),
				layer,
				...(layer === "project" && cwd ? { projectCwd: cwd } : {}),
			});
		}
	};
	if (input.scope !== "project") add("global");
	if (input.scope !== "global") {
		const cwd = await rt.optCwd(
			input.projectCwd ?? (input.scope === "project" ? rt.ctx.defaultCwd : undefined),
		);
		if (cwd) add("project", cwd);
	}
	return out.sort((a, b) => b.replacedAt.localeCompare(a.replacedAt)).slice(0, limit);
}
async function restoreArchive(rt: LifecycleRuntime, raw: unknown): Promise<Nsh.MemoryItem> {
	const input = asObj<Nsh.RestoreMemoryArchiveInput>(raw);
	const archiveId = String(input.archiveId ?? "").trim();
	if (!archiveId) throw new NshHostError("INVALID_ARGS", "archiveId is required");
	const cwd = await rt.optCwd(input.projectCwd);
	const layer: "global" | "project" = cwd ? "project" : "global";
	const dir = layerDir(rt.ctx.agentDir, layer, cwd);
	const lib = await rt.getPiCore();
	if (!lib?.restoreArchiveEntry) throw piCoreUnavailable();
	const file = lib.restoreArchiveEntry(dir, archiveId, "user").file;
	const content = existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "";
	rt.emitSync(layer, "undo", `从归档恢复记忆 ${file}`, cwd);
	rt.syncVector(layer, file, content, cwd);
	return {
		id: rt.deps.encodeRefId({ kind: "file", layer, file }),
		scope: layer,
		title: file.replace(/\.md$/, ""),
		content,
		...(cwd ? { projectCwd: cwd } : {}),
		updatedAt: Date.now(),
	};
}
async function resolveConflict(rt: LifecycleRuntime, raw: unknown): Promise<{ resolved: true }> {
	const { conflictId: rawId, decision } = asObj<Nsh.ResolveMemoryConflictInput>(raw);
	const conflictId = String(rawId ?? "").trim();
	if (!conflictId) throw new NshHostError("INVALID_ARGS", "conflictId is required");
	const res = await Conflicts.resolveMemoryConflict(rt.ctx.agentDir, conflictId, decision, async (c, dec) => {
		const validCwd = c.projectCwd ? await rt.deps.resolveMemoryCwd(rt.ctx, c.projectCwd) : undefined;
		if (dec === "keep_existing") return;
		if (c.layer === "core_profile") {
			const coreLayer: "global" | "project" = validCwd ? "project" : "global";
			let category = typeof c.candidateMeta?.category === "string" ? c.candidateMeta.category.trim() : "";
			if (!category && dec === "adopt_new" && c.existingId) {
				const existing = (await readCore(rt, coreLayer, validCwd)).find((it) => it.id === c.existingId);
				if (existing?.category) category = existing.category;
			}
			await upsertCore(rt, {
				...(dec === "adopt_new" && c.existingId ? { id: c.existingId } : {}),
				layer: coreLayer,
				...(validCwd ? { projectCwd: validCwd } : {}),
				category: category || "general",
				text: c.candidateText.slice(0, 120),
				locked: dec === "adopt_new" ? c.existingLocked : false,
				...(dec === "adopt_new" ? { confirmLockedOverwrite: true } : {}),
			});
			return;
		}
		const targetFile =
			dec === "adopt_new" && c.existingFile && isSafeMemoryEntryFile(c.existingFile)
				? c.existingFile.normalize("NFC")
				: undefined;
		const saved = await rt.deps.upsert(rt.ctx, {
			...(targetFile ? { id: rt.deps.encodeRefId({ kind: "file", layer: c.layer, file: targetFile }) } : {}),
			scope: c.layer,
			...(validCwd ? { projectCwd: validCwd } : {}),
			title: String(c.candidateMeta?.title ?? c.candidateText.slice(0, 60)),
			content: c.candidateText,
			type: c.candidateMeta?.type ?? "feedback",
		});
		const ref = rt.deps.decodeRefId(saved.id);
		if (ref?.kind === "file") rt.syncVector(ref.layer, ref.file, saved.content, saved.projectCwd);
	});
	rt.emitSync(res.conflict.layer, "update", `已解决记忆冲突 (${decision})`, res.conflict.projectCwd);
	return { resolved: true };
}
async function undoActivity(rt: LifecycleRuntime, raw: unknown) {
	const { activityId, undoGroupId } = asObj<Nsh.UndoMemoryActivityInput>(raw);
	const undoneRows: ActivityLog.UndoRowReport[] = [];
	const res = await ActivityLog.undoMemoryActivity({
		agentDir: rt.ctx.agentDir,
		activityId,
		undoGroupId,
		piCore: await rt.getPiCore(),
		resolveLayerDir: async (layer, cwd) =>
			layer !== "project" && !cwd
				? layerDir(rt.ctx.agentDir, "global")
				: layerDir(
						rt.ctx.agentDir,
						"project",
						await rt.deps.resolveMemoryCwd(rt.ctx, cwd ?? rt.ctx.defaultCwd),
					),
		onRowUndone: (info) => undoneRows.push(info),
	});
	for (const row of undoneRows) {
		const vecLayer: "global" | "project" = row.projectCwd ? "project" : "global";
		const msg = `撤销记忆变更（恢复 ${row.restoredFiles.length} / 移除 ${row.removedFiles.length}）`;
		rt.emitSync(row.layer, "undo", msg, row.projectCwd, activityId);
		for (const f of row.removedFiles) rt.syncVector(vecLayer, f, null, row.projectCwd);
		for (const f of row.restoredFiles) {
			const fp = join(row.dir, f);
			rt.syncVector(vecLayer, f, existsSync(fp) ? readFileSync(fp, "utf8") : null, row.projectCwd);
		}
	}
	return res;
}
function makeLifecycleRuntime(ctx: Nsh.NshHostContext, deps: MemoryLifecycleDeps) {
	const syncBus = deps.syncBus ?? new SyncBus.MemorySyncBus((ev) => ctx.emitEvent(ev));
	const ownedCache = createOwnedVectorCacheGetter(ctx.agentDir, ctx.onClose);
	const getCache = (create = true) => deps.vectorCache ?? deps.getVectorCache?.(create) ?? ownedCache(create);
	return {
		ctx,
		deps,
		getPiCore: async () =>
			(await (deps.loadPiCore?.() ?? loadBundledPiCoreLibrary(ctx.extensionRoots).catch(() => undefined))) as
				| PiCoreLifecycleApi
				| undefined,
		optCwd: async (raw?: string) => (raw?.trim() ? await deps.resolveMemoryCwd(ctx, raw) : undefined),
		makeLoc: (layer: "global" | "project", cwd?: string): CoreLoc =>
			layer === "project"
				? { layer, projectPath: cwd }
				: { layer, globalDir: resolveGlobalMemoryDir({ agentDir: ctx.agentDir }) },
		emitSync: (
			scope: SyncBus.MemorySyncScope,
			kind: SyncBus.MemorySyncDeltaKind,
			deltaSummary: string,
			projectCwd?: string,
			activityId?: string,
		) =>
			syncBus.publishChange({
				scope,
				kind,
				deltaSummary,
				...(projectCwd ? { projectCwd } : {}),
				...(activityId ? { activityId } : {}),
			}),
		syncVector: (layer: "global" | "project", file: string, text: string | null, cwd?: string) => {
			const projectHash = layer === "project" ? hashMemoryProjectPath(cwd ?? "") : "";
			if (text === null) {
				try {
					getCache(false)?.invalidateByFile(layer, projectHash, file);
				} catch {
					return;
				}
				return;
			}
			const embedFn = ctx.backend.localEmbed?.createRecallEmbedder()?.embedTexts;
			if (!embedFn && !deps.vectorCache) return;
			void Promise.resolve()
				.then(() => getCache(true)?.refreshMemoryVector({ layer, projectHash, file, text }, embedFn))
				.catch(() => undefined);
		},
	};
}
export function createMemoryLifecycleHandlers(
	ctx: Nsh.NshHostContext,
	deps: MemoryLifecycleDeps,
): Record<string, Nsh.RpcHandler> {
	const rt = makeLifecycleRuntime(ctx, deps);
	const map: Record<string, Nsh.RpcHandler> = {
		"memory.listCoreProfile": async (r) => {
			const cwd = await rt.optCwd(asObj<Nsh.ListCoreProfileInput>(r).projectCwd);
			const [global, project] = [await readCore(rt, "global"), cwd ? await readCore(rt, "project", cwd) : []];
			return { global, project, maxTotal: CORE_MAX_GLOBAL };
		},
		"memory.upsertCoreProfile": (r) => upsertCore(rt, asObj<Nsh.UpsertCoreProfileInput>(r)),
		"memory.demoteCoreProfile": (r) => demoteCoreProfile(rt, r),
		"memory.toggleLock": (r) => toggleLock(rt, r),
		"memory.listActivity": async (r) => {
			const i = asObj<Nsh.ListMemoryActivityInput>(r);
			const cwd = await rt.optCwd(i.projectCwd);
			const rows = ActivityLog.listMemoryActivity(ctx.agentDir, {
				...i,
				...(cwd ? { projectCwd: cwd } : {}),
			});
			return enrichActivitiesWithLockState(rt, rows);
		},
		"memory.undoActivity": (r) => undoActivity(rt, r),
		"memory.listArchive": (r) => listArchive(rt, r),
		"memory.restoreArchive": (r) => restoreArchive(rt, r),
		"memory.listConflicts": async (r) => {
			const cwd = await rt.optCwd(asObj<Nsh.ListMemoryConflictsInput>(r).projectCwd);
			return Conflicts.listMemoryConflicts(ctx.agentDir, { ...(cwd ? { projectCwd: cwd } : {}) });
		},
		"memory.resolveConflict": (r) => resolveConflict(rt, r),
		"memory.getPolicy": () => Conflicts.readMemoryPolicy(ctx.agentDir),
		"memory.setPolicy": (r) => Conflicts.writeMemoryPolicy(ctx.agentDir, asObj<Nsh.MemoryPolicySettings>(r)),
	};
	return Object.fromEntries(
		Object.entries(map).map(([k, f]) => [k, (...a: unknown[]) => wrap(() => Promise.resolve(f(...a)))]),
	);
}
