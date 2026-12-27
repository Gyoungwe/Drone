import { realpath as fsRealpath } from "node:fs";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { MemoryEntryRef } from "@drone/shared";
import { MEMORY_SANITIZED_FALLBACK, sanitizeMemoryText } from "@gyoungwe/drone-contracts/memory-sanitize";
import { normalizeHostAlias } from "../../extensions/ask-user-memory-proposal";
import {
	createOwnedVectorCacheGetter,
	notifyLayer1MemoryMutation,
} from "../../extensions/memory-host-bridges";
import { createProjectRoster } from "../../project/project-roster";
import type { MemoryVectorCache } from "../../services/memory-vector-cache";
import { type MemoryItem, type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { expandHomePath } from "./knowledge-helpers";
import { applyMemoryGroom, previewMemoryGroom } from "./memory-groom";
import { createMemoryLifecycleHandlers } from "./memory-lifecycle";
import {
	listMemoryProposals,
	normalizeProposalType,
	ProposalResolutionIdempotency,
	resolveMemoryProposal,
} from "./memory-proposal-resolve";
import { listRecentAcceptedMemories } from "./memory-proposal-scope";
import { assertPathWithinRoots, isProtectedRoot, publicPath, resolveCanonicalPath } from "./workspace";

const realpathNative = promisify(fsRealpath.native);

function encodeRefId(ref: MemoryEntryRef): string {
	if (ref.kind === "file") return `file:${ref.layer}:${ref.file}`;
	return `obs:${ref.layer}:${ref.id}`;
}

function decodeRefId(id: string): MemoryEntryRef | null {
	const parts = id.split(":");
	if (parts.length < 3) return null;
	const [kind, layer, ...rest] = parts;
	if (layer !== "project" && layer !== "global") return null;
	const value = rest.join(":");
	if (kind === "file" && value && !/[/\\\0]/.test(value) && value !== ".." && value !== ".")
		return { kind: "file", layer, file: value };
	if (kind === "obs" && /^\d+$/.test(value)) {
		const num = Number(value);
		if (Number.isSafeInteger(num)) return { kind: "observation", layer, id: num };
	}
	return null;
}

async function readRegisteredProjects(ctx: NshHostContext): Promise<string[]> {
	const roster = createProjectRoster({
		agentDir: ctx.agentDir,
		listSessionCwds: async () =>
			((await ctx.backend.sessions?.listAllSessions().catch(() => [])) ?? []).map((m) => m.cwd),
	});
	try {
		return (await roster.list()).projects;
	} catch {
		return [];
	}
}

async function allowedMemoryRoots(ctx: NshHostContext): Promise<string[]> {
	const candidates = [ctx.defaultCwd, ...ctx.workspaceRoots, ...(await readRegisteredProjects(ctx))];
	const seen = new Set<string>();
	const roots: string[] = [];
	for (const raw of candidates) {
		if (!raw?.trim()) continue;
		const canonical = await resolveCanonicalPath(raw).catch(() => "");
		if (!canonical || isProtectedRoot(canonical) || seen.has(canonical)) continue;
		const safe = await publicPath(ctx, canonical).catch(() => "");
		if (!safe) continue;
		seen.add(safe);
		roots.push(safe);
	}
	return roots;
}

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

async function resolveMemoryCwd(ctx: NshHostContext, rawPath: unknown): Promise<string> {
	if (typeof rawPath !== "string" || hasControlChar(rawPath)) {
		throw new NshHostError("INVALID_PATH", "Invalid memory project path");
	}
	const expanded = expandHomePath(rawPath);
	if (!expanded) {
		throw new NshHostError("INVALID_PATH", "Invalid memory project path");
	}
	const roots = await allowedMemoryRoots(ctx);
	const target = isAbsolute(expanded) ? await realpathNative(expanded).catch(() => expanded) : expanded;
	const canonicalTarget = await resolveCanonicalPath(target).catch(() => null);
	if (canonicalTarget) await publicPath(ctx, canonicalTarget);
	const safe = await assertPathWithinRoots(target, roots);
	return publicPath(ctx, safe);
}

async function tryResolveDefaultMemoryCwd(ctx: NshHostContext): Promise<string | null> {
	if (!ctx.defaultCwd?.trim()) return null;
	try {
		return await resolveMemoryCwd(ctx, ctx.defaultCwd);
	} catch (error) {
		if (error instanceof NshHostError) return null;
		throw error;
	}
}

export function createMemoryHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const proposalIdempotency = new ProposalResolutionIdempotency<MemoryItem>();
	const getVectorCache = createOwnedVectorCacheGetter(ctx.agentDir, ctx.onClose);
	const upsertWithSideEffects = (c: NshHostContext, raw: unknown) => upsert(c, raw, getVectorCache);
	const proposalDeps = { encodeRefId, resolveMemoryCwd, listFromSingleCwd, upsert: upsertWithSideEffects };
	return {
		"memory.upsert": (raw) => upsertWithSideEffects(ctx, raw),
		"memory.list": async (rawScope, rawProjectCwd): Promise<MemoryItem[]> => {
			const scope = rawScope === "project" || rawScope === "global" ? rawScope : undefined;
			if (rawProjectCwd !== undefined && rawProjectCwd !== null) {
				if (typeof rawProjectCwd !== "string" || hasControlChar(rawProjectCwd)) {
					throw new NshHostError("INVALID_PATH", "Invalid memory project path");
				}
				const rawCwd = rawProjectCwd.trim();
				if (!rawCwd) throw new NshHostError("INVALID_PATH", "Invalid memory project path");
				if (rawCwd === "*") return listAcrossProjects(ctx, scope);
				const cwd = await resolveMemoryCwd(ctx, rawCwd);
				return listFromSingleCwd(ctx, cwd, scope);
			}
			if (scope === "global") {
				return listFromSingleCwd(ctx, null, "global");
			}
			if (!ctx.defaultCwd?.trim()) {
				if (scope === "project") return [];
				return listFromSingleCwd(ctx, null, "global");
			}
			if (scope === "project") {
				const cwd = await resolveMemoryCwd(ctx, ctx.defaultCwd);
				return listFromSingleCwd(ctx, cwd, "project");
			}
			const cwd = await tryResolveDefaultMemoryCwd(ctx);
			return listFromSingleCwd(ctx, cwd, cwd ? undefined : "global");
		},
		"memory.remove": (rawId, rawProjectCwd) => removeMemory(ctx, getVectorCache, rawId, rawProjectCwd),
		"memory.listProposals": (rawFilter) => listMemoryProposals(ctx, rawFilter),
		"memory.listRecentAccepted": (rawFilter) => listRecentAcceptedMemories(ctx, rawFilter),
		"memory.resolveProposal": (rawId, rawAction, rawOptions) =>
			resolveMemoryProposal(ctx, proposalDeps, proposalIdempotency, rawId, rawAction, rawOptions),
		"memory.groomPreview": (rawInput) => previewMemoryGroom(ctx, proposalDeps, rawInput),
		"memory.groomApply": (rawInput) => applyMemoryGroom(ctx, proposalDeps, rawInput),
		...createMemoryLifecycleHandlers(ctx, {
			resolveMemoryCwd,
			decodeRefId,
			encodeRefId,
			upsert: upsertWithSideEffects,
			syncBus: ctx.memorySyncBus,
			vectorCache: getVectorCache(),
		}),
	};
}

async function removeMemory(
	ctx: NshHostContext,
	getVectorCache: () => MemoryVectorCache | undefined,
	rawId: unknown,
	rawProjectCwd: unknown,
): Promise<void> {
	const id = String(rawId ?? "");
	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	const ref = decodeRefId(id);
	if (!ref) throw new NshHostError("INVALID_ARGS", `Invalid memory ref id: ${id}`);
	const hasExplicitCwd = rawProjectCwd !== undefined && rawProjectCwd !== null;
	const cwd =
		!hasExplicitCwd && ref.layer === "global"
			? null
			: await resolveMemoryCwd(ctx, hasExplicitCwd ? rawProjectCwd : ctx.defaultCwd);
	await mem.delete(cwd, ref);
	notifyLayer1MemoryMutation({
		getCache: getVectorCache,
		syncBus: ctx.memorySyncBus,
		ref,
		cwd,
		kind: "undo",
		deltaSummary: `删除记忆：${ref.kind === "file" ? ref.file : String(ref.id)}`,
		vectorText: null,
	});
}

function normalizeTitle(value: string): string {
	return value.replaceAll(/\s+/g, " ").trim().normalize("NFC");
}

function normalizeContent(value: string): string {
	return value.replaceAll(/\r\n?/g, "\n").trim().normalize("NFC");
}

async function verifyAndNotifyUpsert(
	ctx: NshHostContext,
	getVectorCache: (() => MemoryVectorCache | undefined) | undefined,
	params: {
		readonly ref: MemoryEntryRef;
		readonly existingRef: MemoryEntryRef | null;
		readonly cwd: string | null;
		readonly scope: "project" | "global";
		readonly title: string;
		readonly content: string;
	},
): Promise<MemoryItem> {
	const { ref, existingRef, cwd, scope, title, content } = params;
	const saved = (await listFromSingleCwd(ctx, cwd, scope)).find((item) => item.id === encodeRefId(ref));
	const expectedContent = saved?.editedByUser
		? content
		: sanitizeMemoryText(content, {
				fallback: content.trim() ? MEMORY_SANITIZED_FALLBACK : "",
			});
	if (
		!saved ||
		normalizeTitle(saved.title) !== normalizeTitle(title) ||
		normalizeContent(saved.content) !== normalizeContent(expectedContent)
	)
		throw new Error("Memory write verification failed");
	notifyLayer1MemoryMutation({
		getCache: getVectorCache,
		embedTexts: ctx.backend.localEmbed?.createRecallEmbedder()?.embedTexts,
		syncBus: ctx.memorySyncBus,
		ref,
		cwd,
		kind: existingRef ? "update" : "add",
		deltaSummary: `${existingRef ? "更新" : "新增"}记忆：${saved.title.slice(0, 60)}`,
		vectorText: [saved.title, saved.content].filter(Boolean).join(" "),
	});
	return saved;
}

async function upsert(
	ctx: NshHostContext,
	rawItem: unknown,
	getVectorCache?: () => MemoryVectorCache | undefined,
): Promise<MemoryItem> {
	const input = (rawItem ?? {}) as Omit<MemoryItem, "id" | "updatedAt"> & {
		id?: string;
		type?: unknown;
		host?: unknown;
	};
	const scope = input.scope === "global" ? "global" : "project";
	const hasExplicitCwd = input.projectCwd !== undefined && input.projectCwd !== null;
	const cwd =
		!hasExplicitCwd && scope === "global"
			? null
			: await resolveMemoryCwd(ctx, hasExplicitCwd ? input.projectCwd : ctx.defaultCwd);
	const title = String(input.title ?? "").trim();
	const content = String(input.content ?? "");
	if (!title) throw new NshHostError("INVALID_ARGS", "Memory title is required");

	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	const existingRef = input.id ? decodeRefId(input.id) : null;
	if (input.id && existingRef?.layer !== scope) throw new NshHostError("INVALID_ARGS", "Invalid memory id");
	const memoryType = normalizeProposalType(input.type) ?? "project";
	const host = memoryType === "reference" ? normalizeHostAlias(input.host) : undefined;
	if (existingRef) {
		const editHost =
			input.host === ""
				? ""
				: input.type === undefined || normalizeProposalType(input.type) === "reference"
					? normalizeHostAlias(input.host)
					: undefined;
		await mem.edit(cwd, existingRef, {
			title,
			body: content,
			...(editHost !== undefined ? { host: editHost } : {}),
		});
	}
	const ref =
		existingRef ??
		(
			await mem.create(cwd, {
				layer: scope,
				kind: "note",
				type: memoryType,
				claim: "judgment",
				title,
				body: content,
				...(host ? { host } : {}),
			})
		).ref;
	try {
		return await verifyAndNotifyUpsert(ctx, getVectorCache, {
			ref,
			existingRef,
			cwd,
			scope,
			title,
			content,
		});
	} catch (error) {
		if (!existingRef) await mem.delete?.(cwd, ref)?.catch(() => undefined);
		throw error;
	}
}

function toMemoryItem(
	entry: {
		ref: MemoryEntryRef;
		layer: "project" | "global";
		title: string;
		body: string;
		type?: string;
		host?: string;
		userEdited?: boolean;
		editedByUser?: boolean;
		locked?: boolean;
		updatedAt?: number;
		createdAt?: number;
	},
	projectCwd?: string,
): MemoryItem {
	const type = normalizeProposalType(entry.type);
	const host = type === "reference" ? normalizeHostAlias(entry.host) : undefined;
	const editedByUser = Boolean(entry.editedByUser || entry.userEdited);
	const sanitizedBody = sanitizeMemoryText(entry.body, {
		editedByUser,
		fallback: entry.body.trim() ? MEMORY_SANITIZED_FALLBACK : "",
	});
	return {
		id: encodeRefId(entry.ref),
		scope: entry.layer,
		title: entry.title,
		content: sanitizedBody,
		...(entry.layer === "project" && projectCwd ? { projectCwd } : {}),
		...(type ? { type } : {}),
		...(host ? { host } : {}),
		...(editedByUser ? { editedByUser: true } : {}),
		...(entry.locked ? { locked: true } : {}),
		updatedAt: entry.updatedAt ?? entry.createdAt ?? Date.now(),
	};
}

async function listFromSingleCwd(
	ctx: NshHostContext,
	cwd: string | null,
	scope?: "project" | "global",
): Promise<MemoryItem[]> {
	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	const entries = await mem.entries(cwd);
	const all = [...(entries.project ?? []), ...(entries.global ?? [])].map((entry) =>
		toMemoryItem(entry, cwd ?? undefined),
	);
	return scope ? all.filter((item) => item.scope === scope) : all;
}

async function listAcrossProjects(ctx: NshHostContext, scope?: "project" | "global"): Promise<MemoryItem[]> {
	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	if (scope === "global") {
		return listFromSingleCwd(ctx, null, "global");
	}
	const roots = await allowedMemoryRoots(ctx);
	if (roots.length === 0) {
		return scope === "project" ? [] : listFromSingleCwd(ctx, null, "global");
	}
	const targets = roots;
	const projectItems: MemoryItem[] = [];
	const globalItems: MemoryItem[] = [];
	const seenProject = new Set<string>();
	const seenGlobal = new Set<string>();
	let readAnyRoot = false;

	for (const root of targets) {
		const entries = await mem.entries(root).catch(() => null);
		if (!entries) continue;
		readAnyRoot = true;
		for (const entry of entries.project ?? []) {
			const id = encodeRefId(entry.ref);
			const key = `${root}::${id}`;
			if (seenProject.has(key)) continue;
			seenProject.add(key);
			projectItems.push(toMemoryItem(entry, root));
		}
		if (scope === "project") continue;
		for (const entry of entries.global ?? []) {
			const id = encodeRefId(entry.ref);
			if (seenGlobal.has(id)) continue;
			seenGlobal.add(id);
			globalItems.push(toMemoryItem(entry));
		}
	}
	if (scope === "project") return projectItems;
	if (!readAnyRoot) return listFromSingleCwd(ctx, null, "global");
	return [...projectItems, ...globalItems];
}
