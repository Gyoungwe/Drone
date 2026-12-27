import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryEntryRef } from "@drone/shared";
import { containsSensitiveOrUnsafeContent } from "../../extensions/ask-user-memory-proposal";
import { loadBundledPiCoreLibrary } from "../../extensions/pi-core-library";
import * as ActivityLog from "../../services/memory-activity-log";
import * as Conflicts from "../../services/memory-conflicts-store";
import { resolveGlobalMemoryDir } from "../../services/memory-global-dir";
import * as SyncBus from "../../services/memory-sync-bus";
import type * as Nsh from "../types";
import { NshHostError } from "../types";

const CORE_FILE = "core-profile.md";
const CORE_MAX_GLOBAL = 30;
const CORE_MAX_CHARS = 120;
const CATEGORY_RE = /^[a-z0-9_-]{1,24}$/u;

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
	readonly loadPiCore?: () => Promise<PiCoreLifecycleApi | undefined>;
}
interface LifecycleRuntime {
	readonly ctx: Nsh.NshHostContext;
	readonly deps: MemoryLifecycleDeps;
	readonly getPiCore: () => Promise<PiCoreLifecycleApi | undefined>;
	readonly optCwd: (raw?: string) => Promise<string | undefined>;
	readonly makeLoc: (layer: "global" | "project", cwd?: string) => CoreLoc;
	readonly emitSync: (
		scope: SyncBus.MemorySyncScope,
		kind: SyncBus.MemorySyncDeltaKind,
		summary: string,
		cwd?: string,
		activityId?: string,
	) => void;
}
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

async function readCore(
	rt: LifecycleRuntime,
	layer: "global" | "project",
	cwd?: string,
): Promise<Nsh.CoreProfileItem[]> {
	const lib = await rt.getPiCore();
	if (lib?.readCoreProfile) {
		return lib.readCoreProfile(rt.makeLoc(layer, cwd)).items.map((it) => ({
			...it,
			layer,
			...(layer === "project" && cwd ? { projectCwd: cwd } : {}),
		}));
	}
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
	if (!text || text.length > CORE_MAX_CHARS) {
		throw new NshHostError("INVALID_ARGS", "Core profile text must be 1..120 chars");
	}
	if (containsSensitiveOrUnsafeContent(text)) {
		throw new NshHostError("INVALID_ARGS", "Unsafe core profile content");
	}
	const lib = await rt.getPiCore();
	let saved: Nsh.CoreProfileItem;
	let demoted: { file: string; archiveId: string } | undefined;
	if (lib?.upsertCoreProfile) {
		const res = lib.upsertCoreProfile(
			rt.makeLoc(layer, cwd),
			{ id: input.id, category, text, locked: input.locked, origin: "user_manual" },
			{ actor: "user" },
		);
		saved = { ...res.item, layer, ...(cwd ? { projectCwd: cwd } : {}) };
		demoted = res.demoted;
	} else {
		saved = SyncBus.upsertCoreProfileFallback(layerDir(rt.ctx.agentDir, layer, cwd), layer, {
			id: input.id,
			category,
			text,
			locked: input.locked,
			projectCwd: cwd,
		});
	}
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
			let matched = false;
			if (lib?.toggleCoreProfileLock) {
				try {
					lib.toggleCoreProfileLock(rt.makeLoc(layer, cwd), id, locked);
					matched = true;
				} catch {
					matched = false;
				}
			} else {
				matched = Conflicts.toggleCoreProfileLockFallback(
					layerDir(rt.ctx.agentDir, layer, cwd),
					layer,
					id,
					locked,
					updatedAt,
					cwd,
				);
			}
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
	const input = (raw && typeof raw === "object" ? raw : {}) as Nsh.ListMemoryArchiveInput;
	const limit =
		typeof input.limit === "number" && input.limit > 0 ? Math.min(Math.floor(input.limit), 200) : 50;
	const lib = await rt.getPiCore();
	const out: Nsh.MemoryArchiveEntry[] = [];
	const add = (layer: "global" | "project", cwd?: string) => {
		const dir = layerDir(rt.ctx.agentDir, layer, cwd);
		out.push(
			...(lib?.listArchiveEntries
				? lib
						.listArchiveEntries(dir, { limit })
						.map((r) => ({ ...r, layer, ...(cwd ? { projectCwd: cwd } : {}) }))
				: Conflicts.readArchiveFallback(dir, layer, cwd, limit)),
		);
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
	const input = (raw ?? {}) as Nsh.RestoreMemoryArchiveInput;
	const archiveId = String(input.archiveId ?? "").trim();
	if (!archiveId) throw new NshHostError("INVALID_ARGS", "archiveId is required");
	const cwd = await rt.optCwd(input.projectCwd);
	const layer: "global" | "project" = cwd ? "project" : "global";
	const dir = layerDir(rt.ctx.agentDir, layer, cwd);
	const lib = await rt.getPiCore();
	const file = lib?.restoreArchiveEntry
		? lib.restoreArchiveEntry(dir, archiveId, "user").file
		: ActivityLog.restoreArchiveFileFallback(dir, archiveId);
	rt.emitSync(layer, "undo", `从归档恢复记忆 ${file}`, cwd);
	return {
		id: rt.deps.encodeRefId({ kind: "file", layer, file }),
		scope: layer,
		title: file.replace(/\.md$/, ""),
		content: existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "",
		...(cwd ? { projectCwd: cwd } : {}),
		updatedAt: Date.now(),
	};
}

async function resolveConflict(rt: LifecycleRuntime, raw: unknown): Promise<{ resolved: true }> {
	const { conflictId: rawId, decision } = (raw ?? {}) as Nsh.ResolveMemoryConflictInput;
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
		await rt.deps.upsert(rt.ctx, {
			...(dec === "adopt_new" && c.existingFile
				? { id: rt.deps.encodeRefId({ kind: "file", layer: c.layer, file: c.existingFile }) }
				: {}),
			scope: c.layer,
			...(c.projectCwd ? { projectCwd: c.projectCwd } : {}),
			title: String(c.candidateMeta?.title ?? c.candidateText.slice(0, 60)),
			content: c.candidateText,
			type: c.candidateMeta?.type ?? "feedback",
		});
	});
	rt.emitSync(res.conflict.layer, "update", `已解决记忆冲突 (${decision})`, res.conflict.projectCwd);
	return { resolved: true };
}

async function undoActivity(rt: LifecycleRuntime, raw: unknown) {
	const input = (raw && typeof raw === "object" ? raw : {}) as Nsh.UndoMemoryActivityInput;
	const res = await ActivityLog.undoMemoryActivity({
		agentDir: rt.ctx.agentDir,
		activityId: input.activityId,
		undoGroupId: input.undoGroupId,
		piCore: await rt.getPiCore(),
	});
	rt.emitSync(
		"global",
		"undo",
		`撤销记忆变更（恢复 ${res.restoredFiles.length} / 移除 ${res.removedFiles.length}）`,
		undefined,
		input.activityId,
	);
	return res;
}

function makeLifecycleRuntime(ctx: Nsh.NshHostContext, deps: MemoryLifecycleDeps): LifecycleRuntime {
	const syncBus = deps.syncBus ?? new SyncBus.MemorySyncBus((ev) => ctx.emitEvent(ev));
	return {
		ctx,
		deps,
		getPiCore: async () =>
			deps.loadPiCore
				? deps.loadPiCore()
				: ((await loadBundledPiCoreLibrary(ctx.extensionRoots).catch(() => undefined)) as
						| PiCoreLifecycleApi
						| undefined),
		optCwd: async (raw?: string) => (raw?.trim() ? await deps.resolveMemoryCwd(ctx, raw) : undefined),
		makeLoc: (layer, cwd) =>
			layer === "project"
				? { layer, projectPath: cwd }
				: { layer, globalDir: resolveGlobalMemoryDir({ agentDir: ctx.agentDir }) },
		emitSync: (scope, kind, deltaSummary, cwd, activityId) =>
			syncBus.publishChange({
				scope,
				kind,
				deltaSummary,
				...(cwd ? { projectCwd: cwd } : {}),
				...(activityId ? { activityId } : {}),
			}),
	};
}

export function createMemoryLifecycleHandlers(
	ctx: Nsh.NshHostContext,
	deps: MemoryLifecycleDeps,
): Record<string, Nsh.RpcHandler> {
	const rt = makeLifecycleRuntime(ctx, deps);
	return {
		"memory.listCoreProfile": async (raw): Promise<Nsh.CoreProfileSnapshot> => {
			const cwd = await rt.optCwd(((raw ?? {}) as Nsh.ListCoreProfileInput).projectCwd);
			return {
				global: await readCore(rt, "global"),
				project: cwd ? await readCore(rt, "project", cwd) : [],
				maxTotal: CORE_MAX_GLOBAL,
			};
		},
		"memory.upsertCoreProfile": (raw) =>
			wrap(() => upsertCore(rt, (raw ?? {}) as Nsh.UpsertCoreProfileInput)),
		"memory.toggleLock": (raw) => wrap(() => toggleLock(rt, raw)),
		"memory.listActivity": async (raw) => {
			const input = (raw && typeof raw === "object" ? raw : {}) as Nsh.ListMemoryActivityInput;
			const cwd = await rt.optCwd(input.projectCwd);
			return ActivityLog.listMemoryActivity(ctx.agentDir, { ...input, ...(cwd ? { projectCwd: cwd } : {}) });
		},
		"memory.undoActivity": (raw) => wrap(() => undoActivity(rt, raw)),
		"memory.listArchive": (raw) => listArchive(rt, raw),
		"memory.restoreArchive": (raw) => wrap(() => restoreArchive(rt, raw)),
		"memory.listConflicts": async (raw) => {
			const cwd = await rt.optCwd(((raw ?? {}) as Nsh.ListMemoryConflictsInput).projectCwd);
			return Conflicts.listMemoryConflicts(ctx.agentDir, { ...(cwd ? { projectCwd: cwd } : {}) });
		},
		"memory.resolveConflict": (raw) => wrap(() => resolveConflict(rt, raw)),
		"memory.getPolicy": async () => Conflicts.readMemoryPolicy(ctx.agentDir),
		"memory.setPolicy": (raw) =>
			wrap(async () => Conflicts.writeMemoryPolicy(ctx.agentDir, (raw ?? {}) as Nsh.MemoryPolicySettings)),
	};
}
