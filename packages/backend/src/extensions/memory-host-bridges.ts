import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { MemoryEntryRef } from "@drone/shared";
import { redactSecrets } from "@gyoungwe/drone-contracts";
import { createLogger } from "../log";
import { areSameProjectPathsSync } from "../project/project-path";
import { addMemoryConflict } from "../services/memory-conflicts-store";
import type { MemorySyncBus } from "../services/memory-sync-bus";
import {
	buildMemoryVectorKey,
	hashMemoryProjectPath,
	MEMORY_VECTORS_DB_FILENAME,
	MemoryVectorCache,
} from "../services/memory-vector-cache";
import type { ExtensionContext } from "../session-engine/sdk";
import type { EventBus } from "./host-events";

const log = createLogger("harness");

export const MEMORY_VECTOR_LOOKUP_CHANNEL = "drone:harness/memory-vector-lookup/v1";
export const MEMORY_CONFLICT_CHANNEL = "drone:memory-conflict/v1";

export interface MemoryVectorLookupEntry {
	readonly id: string;
	readonly layer: "global" | "project";
	readonly file: string;
	readonly projectPath?: string;
}

export type MemoryVectorLookupFn = (
	entries: readonly MemoryVectorLookupEntry[],
) => ReadonlyMap<string, Float32Array>;

function stripTrailingSep(raw: string): string {
	const trimmed = raw.trim();
	if (/^[A-Za-z]:[\\/]?$/.test(trimmed) || trimmed === "/") return trimmed;
	return trimmed.replace(/[/\\]+$/, "");
}

function canonicalizePath(raw: string): string {
	const trimmed = stripTrailingSep(raw);
	if (!trimmed) return "";
	try {
		return stripTrailingSep(realpathSync.native(trimmed));
	} catch {
		return trimmed;
	}
}

/** Builds a read-only `vectorLookup` over `memory-vectors.sqlite` for Layer 1 semantic recall. */
export function createMemoryVectorLookup(
	getCache: () => MemoryVectorCache | undefined,
): MemoryVectorLookupFn {
	return (entries) => {
		const result = new Map<string, Float32Array>();
		if (entries.length === 0) return result;
		const cache = getCache();
		if (!cache) return result;
		for (const entry of entries) {
			if (!entry || (entry.layer !== "global" && entry.layer !== "project") || !entry.file) continue;
			const hashes: string[] = [];
			if (entry.layer === "global") {
				hashes.push("");
			} else if (entry.projectPath?.trim()) {
				const rawTrimmed = entry.projectPath.trim().replace(/\/+$/, "");
				const canon = canonicalizePath(rawTrimmed);
				hashes.push(hashMemoryProjectPath(canon));
				if (rawTrimmed && rawTrimmed !== canon) hashes.push(hashMemoryProjectPath(rawTrimmed));
			} else {
				continue;
			}
			for (const projectHash of hashes) {
				const rec = cache.get(buildMemoryVectorKey(entry.layer, projectHash, entry.file));
				if (!rec) continue;
				result.set(`${entry.layer}:${entry.file}`, rec.vector);
				if (entry.id) result.set(entry.id, rec.vector);
				break;
			}
		}
		return result;
	};
}

/** Attaches the read-only `memory-vectors.sqlite` lookup bridge onto a session `pi.events` bus. */
export function attachMemoryVectorLookupBridge(bus: EventBus, lookup: MemoryVectorLookupFn): () => void {
	return bus.on(MEMORY_VECTOR_LOOKUP_CHANNEL, (raw) => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		const req = raw as Record<string, unknown>;
		if (req.v !== 1) return;
		req.vectorLookup = lookup;
	});
}

function resolveSafeConflictProjectCwd(
	layer: "global" | "project" | "core_profile",
	rawProjectCwd: unknown,
	sessionCwd: string,
): { readonly ok: boolean; readonly projectCwd?: string } {
	if (layer === "global") return { ok: true };
	const raw = typeof rawProjectCwd === "string" ? rawProjectCwd.trim() : "";
	if (!raw) {
		if (layer === "core_profile") return { ok: true };
		if (!sessionCwd || sessionCwd.includes("\0") || !isAbsolute(sessionCwd)) return { ok: false };
		return { ok: true, projectCwd: canonicalizePath(sessionCwd) };
	}
	if (raw.includes("\0") || !isAbsolute(raw)) return { ok: false };
	if (!sessionCwd || !areSameProjectPathsSync(raw, sessionCwd)) return { ok: false };
	return { ok: true, projectCwd: canonicalizePath(raw) };
}

/**
 * Subscribes to `drone:memory-conflict/v1` (emitted by `pi-core` on L3_CONFIRM hits),
 * validates canonical project path & trust, redacts secrets, persists to `memory-conflicts.json`,
 * and broadcasts a ledger change over `MemorySyncBus`.
 */
export function attachMemoryConflictBridge(
	bus: EventBus,
	ctx: ExtensionContext,
	options: {
		readonly agentDir: string;
		readonly syncBus?: MemorySyncBus;
	},
	session: { readonly cwd: string; readonly projectTrusted: boolean },
): () => void {
	return bus.on(MEMORY_CONFLICT_CHANNEL, (raw) => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		const payload = raw as Record<string, unknown>;
		if (payload.v !== 1) return;
		if (!session.projectTrusted || ctx.isProjectTrusted?.() !== true) return;
		const layer = payload.layer;
		if (layer !== "global" && layer !== "project" && layer !== "core_profile") return;
		const existingText =
			typeof payload.existingText === "string" ? redactSecrets(payload.existingText).trim() : "";
		const candidateText =
			typeof payload.candidateText === "string" ? redactSecrets(payload.candidateText).trim() : "";
		if (!existingText || !candidateText) return;
		const cwdCheck = resolveSafeConflictProjectCwd(layer, payload.projectCwd, session.cwd);
		if (!cwdCheck.ok) return;
		const reason =
			typeof payload.reason === "string" ? redactSecrets(payload.reason).trim() : "touches_locked_rule";
		const candidateOrigin =
			typeof payload.candidateOrigin === "string" && payload.candidateOrigin.trim()
				? payload.candidateOrigin.trim()
				: "auto_chat";
		const existingId =
			typeof payload.existingId === "string" && payload.existingId.trim()
				? payload.existingId.trim()
				: undefined;
		const existingFile =
			typeof payload.existingFile === "string" && payload.existingFile.trim()
				? payload.existingFile.trim()
				: undefined;
		const candidateMeta =
			payload.candidateMeta &&
			typeof payload.candidateMeta === "object" &&
			!Array.isArray(payload.candidateMeta)
				? (payload.candidateMeta as Record<string, unknown>)
				: undefined;
		void addMemoryConflict(options.agentDir, {
			layer,
			...(cwdCheck.projectCwd ? { projectCwd: cwdCheck.projectCwd } : {}),
			reason: reason || "touches_locked_rule",
			...(existingId ? { existingId } : {}),
			...(existingFile ? { existingFile } : {}),
			existingText,
			existingLocked: payload.existingLocked !== false,
			candidateText,
			candidateOrigin,
			...(candidateMeta ? { candidateMeta } : {}),
		})
			.then(() => {
				options.syncBus?.publishChange({
					scope: layer,
					...(cwdCheck.projectCwd ? { projectCwd: cwdCheck.projectCwd } : {}),
					kind: "update",
					deltaSummary: `检测到记忆冲突：${candidateText.slice(0, 60)}`,
				});
			})
			.catch((err) => log.warn("memory conflict persistence failed", { error: String(err) }));
	});
}

/** Attaches both the read-only vector lookup and conflict persistence bridges for a session. */
export function attachMemoryHostBridges(
	bus: EventBus,
	ctx: ExtensionContext,
	deps: {
		readonly agentDir?: string;
		readonly memorySyncBus?: MemorySyncBus;
		readonly memoryVectorLookup?: MemoryVectorLookupFn;
	},
	session: { readonly cwd: string; readonly projectTrusted: boolean },
): (() => void)[] {
	return [
		...(deps.memoryVectorLookup ? [attachMemoryVectorLookupBridge(bus, deps.memoryVectorLookup)] : []),
		...(deps.agentDir
			? [
					attachMemoryConflictBridge(
						bus,
						ctx,
						{ agentDir: deps.agentDir, syncBus: deps.memorySyncBus },
						session,
					),
				]
			: []),
	];
}

/** Lazy per-handler `MemoryVectorCache` holder with clean close hook (never reopens after close). */
export function createOwnedVectorCacheGetter(
	agentDir: string,
	onClose?: (cb: () => void) => void,
): (createIfMissing?: boolean) => MemoryVectorCache | undefined {
	let owned: MemoryVectorCache | undefined;
	let closed = false;
	onClose?.(() => {
		closed = true;
		owned?.close();
		owned = undefined;
	});
	return (createIfMissing = true) => {
		if (closed) return undefined;
		if (owned) return owned;
		if (!createIfMissing && !existsSync(join(agentDir, "drone", MEMORY_VECTORS_DB_FILENAME))) {
			return undefined;
		}
		try {
			owned = new MemoryVectorCache(agentDir);
			return owned;
		} catch {
			return undefined;
		}
	};
}

/** Non-blocking PM-474 vector refresh/invalidation + `MemorySyncBus` broadcast for Layer 1 RPC mutations. */
export function notifyLayer1MemoryMutation(params: {
	readonly getCache?: (createIfMissing?: boolean) => MemoryVectorCache | undefined;
	readonly embedTexts?: Parameters<MemoryVectorCache["refreshMemoryVector"]>[1];
	readonly syncBus?: MemorySyncBus;
	readonly ref: MemoryEntryRef;
	readonly cwd: string | null;
	readonly kind: "add" | "update" | "undo";
	readonly deltaSummary: string;
	readonly vectorText: string | null;
}): void {
	const { ref, cwd, getCache, embedTexts, vectorText } = params;
	if (ref.kind === "file" && getCache) {
		const projectHash = ref.layer === "project" ? hashMemoryProjectPath(cwd ?? "") : "";
		if (vectorText === null) {
			try {
				getCache(false)?.invalidateByFile(ref.layer, projectHash, ref.file);
			} catch {
				// PM-474: ignore vector cache invalidation failure
			}
		} else if (embedTexts && vectorText.trim()) {
			void Promise.resolve()
				.then(() =>
					getCache(true)?.refreshMemoryVector(
						{ layer: ref.layer, projectHash, file: ref.file, text: vectorText },
						embedTexts,
					),
				)
				.catch(() => undefined);
		}
	}
	params.syncBus?.publishChange({
		scope: ref.layer,
		...(ref.layer === "project" && cwd ? { projectCwd: cwd } : {}),
		kind: params.kind,
		deltaSummary: params.deltaSummary,
	});
}
