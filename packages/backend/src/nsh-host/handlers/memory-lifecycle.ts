import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryEntryRef } from "@drone/shared";
import { containsSensitiveOrUnsafeContent } from "../../extensions/ask-user-memory-proposal";
import { loadBundledPiCoreLibrary } from "../../extensions/pi-core-library";
import * as ActivityLog from "../../services/memory-activity-log";
import * as Conflicts from "../../services/memory-conflicts-store";
import { resolveGlobalMemoryDir } from "../../services/memory-global-dir";
import * as SyncBus from "../../services/memory-sync-bus";
import { hashMemoryProjectPath, MemoryVectorCache } from "../../services/memory-vector-cache";
import type * as Nsh from "../types";
import { NshHostError } from "../types";

const CORE_FILE = "core-profile.md";
const CORE_MAX_GLOBAL = 30;
const CORE_MAX_CHARS = 120;
const CATEGORY_RE = /^[a-z0-9_-]{1,24}$/u;
const asObj = <T>(v: unknown): T => (v && typeof v === "object" ? v : {}) as T;

type CoreLoc = { layer: "global" | "project"; projectPath?: string; globalDir?: string };
type RawCore = Omit<Nsh.CoreProfileItem, "layer" | "projectCwd">;
interface PiCoreLifecycleApi extends ActivityLog.UndoArchiveBridge {
	readCoreProfile?(loc: CoreLoc): { items: readonly RawCore[] };
	upsertCoreProfile?(
		loc: CoreLoc,
		input: { id?: string; category?: string; text: string; locked?: boolean; origin?: string },
		opts?: { actor?: string },
	): { item: RawCore; demoted?: { file: string; archiveId: string } };
	toggleCoreProfileLock?(loc: CoreLoc, id: string, locked: boolean): RawCore;
	toggleMemoryLock?(loc: CoreLoc, file: string, locked: boolean): { file: string; locked: boolean };
	listArchiveEntries?(
		dir: string,
		opts?: { limit?: number },
	): readonly Omit<Nsh.MemoryArchiveEntry, "layer" | "projectCwd">[];
}
export interface MemoryLifecycleDeps {
	readonly resolveMemoryCwd: (ctx: Nsh.NshHostContext, rawPath: unknown) => Promise<string>;
	readonly decodeRefId: (id: string) => MemoryEntryRef | null;
	readonly encodeRefId: (ref: MemoryEntryRef) => string;
	readonly upsert: (ctx: Nsh.NshHostContext, rawItem: unknown) => Promise<Nsh.MemoryItem>;
	readonly syncBus?: SyncBus.MemorySyncBus;
	readonly vectorCache?: MemoryVectorCache;
	readonly loadPiCore?: () => Promise<PiCoreLifecycleApi | undefined>;
}
type LifecycleRuntime = ReturnType<typeof makeLifecycleRuntime>;
const layerDir = (agentDir: string, layer: "global" | "project", cwd?: string): string =>
	layer === "project" && cwd ? join(cwd, ".pi", "pi-core", "memory") : resolveGlobalMemoryDir({ agentDir });
function mapError(err: unknown): never {
	if (err instanceof NshHostError) throw err;
	if (err instanceof ActivityLog.MemoryActivityError || err instanceof Conflicts.MemoryConflictError)
		throw new NshHostError(err.code, err.message);
	const code =
		typeof (err as { code?: unknown })?.code === "string"
			? String((err as { code: string }).code)
			: "INTERNAL_ERROR";
	throw new NshHostError(code, err instanceof Error ? err.message : String(err));
}
const wrap = <T>(fn: () => Promise<T>): Promise<T> => fn().catch(mapError);
async function readCore(rt: LifecycleRuntime, layer: "global" | "project", cwd?: string) {
	const lib = await rt.getPiCore();
	if (lib?.readCoreProfile)
		return lib
			.readCoreProfile(rt.makeLoc(layer, cwd))
			.items.map((it) => ({ ...it, layer, ...(layer === "project" && cwd ? { projectCwd: cwd } : {}) }));
	return Conflicts.readCoreProfileFallback(layerDir(rt.ctx.agentDir, layer, cwd), layer, cwd);
}

async function upsertCore(
	rt: LifecycleRuntime,
	input: Nsh.UpsertCoreProfileInput,
): Promise<Nsh.CoreProfileItem> {
	const layer = input.layer === "project" ? "project" : "global";
	const cwd =
		layer === "project"
			? await rt.deps.resolveMemoryCwd(rt.ctx, input.projectCwd ?? rt.ctx.defaultCwd)
			: undefined;
	const category = (input.category ?? "general").trim().toLowerCase();
	const text = String(input.text ?? "")
		.replaceAll(/\s+/g, " ")
		.trim();
	if (!CATEGORY_RE.test(category)) throw new NshHostError("INVALID_ARGS", `Invalid category: ${category}`);
	if (!text || text.length > CORE_MAX_CHARS)
		throw new NshHostError("INVALID_ARGS", "Core profile text must be 1..120 chars");
	if (containsSensitiveOrUnsafeContent(text))
		throw new NshHostError("INVALID_ARGS", "Unsafe core profile content");
	const lib = await rt.getPiCore();
	const res = lib?.upsertCoreProfile?.(
		rt.makeLoc(layer, cwd),
		{ id: input.id, category, text, locked: input.locked, origin: "user_manual" },
		{ actor: "user" },
	);
	const saved: Nsh.CoreProfileItem = res
		? { ...res.item, layer, ...(cwd ? { projectCwd: cwd } : {}) }
		: SyncBus.upsertCoreProfileFallback(layerDir(rt.ctx.agentDir, layer, cwd), layer, {
				id: input.id,
				category,
				text,
				locked: input.locked,
				projectCwd: cwd,
			});
	const demoted = res?.demoted;
	const act = await ActivityLog.appendMemoryActivity(rt.ctx.agentDir, {
		layer: "core_profile",
		...(cwd ? { projectCwd: cwd } : {}),
		riskTier: demoted ? "L2_AUTO_ARCHIVE" : "L1_AUTO",
		origin: "user_manual",
		action: demoted ? "demote_core" : "promote_core",
		summary: `核心画像：${saved.text.slice(0, 80)}`,
		affectedFiles: demoted ? [CORE_FILE, demoted.file] : [CORE_FILE],
		archiveIds: demoted ? [demoted.archiveId] : [],
	});
	rt.emitSync("core_profile", "update", `核心画像更新：${saved.text.slice(0, 60)}`, cwd, act.activityId);
	rt.syncVector(layer, CORE_FILE, saved.text, cwd);
	if (demoted) rt.syncVector(layer, demoted.file, null, cwd);
	return saved;
}

async function toggleLock(rt: LifecycleRuntime, raw: unknown): Promise<Nsh.ToggleMemoryLockResult> {
	const { id: rawId, locked: rawLocked, projectCwd: rawCwd } = (raw ?? {}) as Nsh.ToggleMemoryLockInput;
	const id = String(rawId ?? "").trim();
	const locked = Boolean(rawLocked);
	if (!id) throw new NshHostError("INVALID_ARGS", "id is required");
	const projectCwd = await rt.optCwd(rawCwd);
	const lib = await rt.getPiCore();
	const updatedAt = new Date().toISOString();
	if (id.startsWith("cp_")) {
		for (const layer of projectCwd ? (["project", "global"] as const) : (["global"] as const)) {
			const cwd = layer === "project" ? projectCwd : undefined;
			const dir = layerDir(rt.ctx.agentDir, layer, cwd);
			let matched = false;
			if (lib?.toggleCoreProfileLock) {
				try {
					lib.toggleCoreProfileLock(rt.makeLoc(layer, cwd), id, locked);
					matched = true;
				} catch {
					matched = false;
				}
			} else matched = Conflicts.toggleCoreProfileLockFallback(dir, layer, id, locked, updatedAt, cwd);
			if (matched) {
				rt.emitSync("core_profile", "lock", `${locked ? "加锁" : "解锁"}核心铁律 ${id}`, cwd);
				return { id, locked, updatedAt };
			}
		}
		throw new NshHostError("NOT_FOUND", `Core profile item not found: ${id}`);
	}
	const ref = rt.deps.decodeRefId(id);
	if (ref?.kind !== "file") throw new NshHostError("INVALID_ARGS", `Unsupported lock id: ${id}`);
	const targetCwd =
		ref.layer === "project"
			? await rt.deps.resolveMemoryCwd(rt.ctx, projectCwd ?? rt.ctx.defaultCwd)
			: undefined;
	if (lib?.toggleMemoryLock) lib.toggleMemoryLock(rt.makeLoc(ref.layer, targetCwd), ref.file, locked);
	else Conflicts.toggleLayer1LockFallback(layerDir(rt.ctx.agentDir, ref.layer, targetCwd), ref.file, locked);
	rt.emitSync(ref.layer, "lock", `${locked ? "加锁" : "解锁"}记忆 ${ref.file}`, targetCwd);
	return { id, locked, updatedAt };
}

async function listArchive(rt: LifecycleRuntime, raw: unknown): Promise<Nsh.MemoryArchiveEntry[]> {
	const input = asObj<Nsh.ListMemoryArchiveInput>(raw);
	const limit =
		typeof input.limit === "number" && input.limit > 0 ? Math.min(Math.floor(input.limit), 200) : 50;
	const lib = await rt.getPiCore();
	const out: Nsh.MemoryArchiveEntry[] = [];
	const add = (layer: "global" | "project", cwd?: string) => {
		const dir = layerDir(rt.ctx.agentDir, layer, cwd);
		const rows = lib?.listArchiveEntries
			? lib
					.listArchiveEntries(dir, { limit })
					.map((r) => ({ ...r, layer, ...(cwd ? { projectCwd: cwd } : {}) }))
			: Conflicts.readArchiveFallback(dir, layer, cwd, limit);
		out.push(...rows);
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
	const file = lib?.restoreArchiveEntry
		? lib.restoreArchiveEntry(dir, archiveId, "user").file
		: ActivityLog.restoreArchiveFileFallback(dir, archiveId);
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
		if (dec === "keep_existing") return;
		if (c.layer === "core_profile") {
			await upsertCore(rt, {
				...(dec === "adopt_new" && c.existingId ? { id: c.existingId } : {}),
				layer: c.projectCwd ? "project" : "global",
				...(c.projectCwd ? { projectCwd: c.projectCwd } : {}),
				category: String(c.candidateMeta?.category ?? "general"),
				text: c.candidateText.slice(0, CORE_MAX_CHARS),
				locked: dec === "adopt_new" ? c.existingLocked : false,
			});
			return;
		}
		const saved = await rt.deps.upsert(rt.ctx, {
			...(dec === "adopt_new" && c.existingFile
				? { id: rt.deps.encodeRefId({ kind: "file", layer: c.layer, file: c.existingFile }) }
				: {}),
			scope: c.layer,
			...(c.projectCwd ? { projectCwd: c.projectCwd } : {}),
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
	const res = await ActivityLog.undoMemoryActivity({
		agentDir: rt.ctx.agentDir,
		activityId,
		undoGroupId,
		piCore: await rt.getPiCore(),
	});
	const summary = `撤销记忆变更（恢复 ${res.restoredFiles.length} / 移除 ${res.removedFiles.length}）`;
	rt.emitSync("global", "undo", summary, undefined, activityId);
	for (const file of res.removedFiles) rt.syncVector("global", file, null);
	for (const file of res.restoredFiles) {
		const fp = join(layerDir(rt.ctx.agentDir, "global"), file);
		rt.syncVector("global", file, existsSync(fp) ? readFileSync(fp, "utf8") : null);
	}
	return res;
}

function makeLifecycleRuntime(ctx: Nsh.NshHostContext, deps: MemoryLifecycleDeps) {
	const syncBus = deps.syncBus ?? new SyncBus.MemorySyncBus((ev) => ctx.emitEvent(ev));
	let owned: MemoryVectorCache | undefined;
	const getCache = (): MemoryVectorCache | undefined => {
		if (deps.vectorCache || owned) return deps.vectorCache ?? owned;
		try {
			owned = new MemoryVectorCache(ctx.agentDir);
			ctx.onClose?.(() => owned?.close());
			return owned;
		} catch {
			return undefined;
		}
	};
	return {
		ctx,
		deps,
		getPiCore: async () =>
			(deps.loadPiCore
				? await deps.loadPiCore()
				: await loadBundledPiCoreLibrary(ctx.extensionRoots).catch(() => undefined)) as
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
				if (deps.vectorCache || owned) getCache()?.invalidateByFile(layer, projectHash, file);
				return;
			}
			const embedFn = ctx.backend.localEmbed?.createRecallEmbedder()?.embedTexts;
			if (!embedFn && !deps.vectorCache) return;
			void Promise.resolve()
				.then(() => getCache()?.refreshMemoryVector({ layer, projectHash, file, text }, embedFn))
				.catch(() => undefined);
		},
	};
}

export function createMemoryLifecycleHandlers(
	ctx: Nsh.NshHostContext,
	deps: MemoryLifecycleDeps,
): Record<string, Nsh.RpcHandler> {
	const rt = makeLifecycleRuntime(ctx, deps);
	return {
		"memory.listCoreProfile": async (raw): Promise<Nsh.CoreProfileSnapshot> => {
			const cwd = await rt.optCwd(asObj<Nsh.ListCoreProfileInput>(raw).projectCwd);
			return {
				global: await readCore(rt, "global"),
				project: cwd ? await readCore(rt, "project", cwd) : [],
				maxTotal: CORE_MAX_GLOBAL,
			};
		},
		"memory.upsertCoreProfile": (raw) => wrap(() => upsertCore(rt, asObj<Nsh.UpsertCoreProfileInput>(raw))),
		"memory.toggleLock": (raw) => wrap(() => toggleLock(rt, raw)),
		"memory.listActivity": async (raw) => {
			const input = asObj<Nsh.ListMemoryActivityInput>(raw);
			const cwd = await rt.optCwd(input.projectCwd);
			return ActivityLog.listMemoryActivity(ctx.agentDir, { ...input, ...(cwd ? { projectCwd: cwd } : {}) });
		},
		"memory.undoActivity": (raw) => wrap(() => undoActivity(rt, raw)),
		"memory.listArchive": (raw) => listArchive(rt, raw),
		"memory.restoreArchive": (raw) => wrap(() => restoreArchive(rt, raw)),
		"memory.listConflicts": async (raw) => {
			const cwd = await rt.optCwd(asObj<Nsh.ListMemoryConflictsInput>(raw).projectCwd);
			return Conflicts.listMemoryConflicts(ctx.agentDir, { ...(cwd ? { projectCwd: cwd } : {}) });
		},
		"memory.resolveConflict": (raw) => wrap(() => resolveConflict(rt, raw)),
		"memory.getPolicy": async () => Conflicts.readMemoryPolicy(ctx.agentDir),
		"memory.setPolicy": (raw) =>
			wrap(async () => Conflicts.writeMemoryPolicy(ctx.agentDir, asObj<Nsh.MemoryPolicySettings>(raw))),
	};
}
