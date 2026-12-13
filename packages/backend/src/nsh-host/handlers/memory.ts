import { createHash } from "node:crypto";
import type { MemoryEntryRef } from "@drone/shared";
import { createProjectRoster } from "../../project/project-roster";
import {
	type MemoryItem,
	type MemoryProposal,
	type NshHostContext,
	NshHostError,
	type ResolveProposalOptions,
	type RpcHandler,
} from "../types";
import { expandHomePath } from "./knowledge-helpers";
import { assertPathWithinRoots, publicPath, resolveCanonicalPath } from "./workspace";

const SUMMARY_TIMEOUT_MS = 2_500;
const SUMMARY_MIN_LENGTH = 140;
const MAX_SUMMARY_CACHE_ENTRIES = 256;
const GLOBAL_SCOPE_HINT =
	/\b(global|all projects|cross-project|user preference|always use|default style)\b|跨项目|全局|通用偏好|默认规则|默认使用/i;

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
		if (!canonical || seen.has(canonical)) continue;
		const safe = await publicPath(ctx, canonical).catch(() => "");
		if (!safe) continue;
		seen.add(safe);
		roots.push(safe);
	}
	return roots;
}

async function resolveMemoryCwd(ctx: NshHostContext, rawPath: string): Promise<string> {
	const expanded = expandHomePath(rawPath);
	if (!expanded || expanded.includes("\0")) {
		throw new NshHostError("INVALID_PATH", "Invalid memory project path");
	}
	const roots = await allowedMemoryRoots(ctx);
	const canonicalTarget = await resolveCanonicalPath(expanded).catch(() => null);
	if (canonicalTarget) await publicPath(ctx, canonicalTarget);
	const safe = await assertPathWithinRoots(expanded, roots);
	return publicPath(ctx, safe);
}

function inferProposalScope(proposal: {
	readonly cwd?: string;
	readonly suggestedTitle?: string;
	readonly suggestedContent?: string;
	readonly suggestedScope?: unknown;
	readonly scope?: unknown;
	readonly layer?: unknown;
}): "project" | "global" {
	for (const candidate of [proposal.suggestedScope, proposal.scope, proposal.layer]) {
		if (candidate === "global" || candidate === "project") return candidate;
	}
	if (!proposal.cwd?.trim()) return "global";
	const text = `${proposal.suggestedTitle ?? ""}\n${proposal.suggestedContent ?? ""}`;
	return GLOBAL_SCOPE_HINT.test(text) ? "global" : "project";
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.catch(() => null),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function polishProposalSummary(
	ctx: NshHostContext,
	cache: Map<string, string>,
	traceId: string,
	rawContent: string,
): Promise<string> {
	const trimmed = rawContent.trim();
	const summarize = ctx.backend.completeSummary;
	if (!trimmed || !summarize) return rawContent;
	if (trimmed.length <= SUMMARY_MIN_LENGTH && !trimmed.includes("\n")) return rawContent;
	const cacheKey = `${traceId}:${createHash("sha256").update(trimmed).digest("hex")}`;
	const cached = cache.get(cacheKey);
	if (cached) {
		cache.delete(cacheKey);
		cache.set(cacheKey, cached);
		return cached;
	}
	const polished = await withTimeout(
		Promise.resolve().then(() =>
			summarize(
				"将以下待沉淀记忆内容整理为简洁、保留关键事实与参数的 1-3 句摘要，不遗漏阈值、路径或决策结论，仅输出整理后的正文。",
				trimmed.slice(0, 2000),
				320,
			),
		),
		SUMMARY_TIMEOUT_MS,
	);
	const text = typeof polished === "string" ? polished.trim() : "";
	if (!text) return rawContent;
	if (cache.has(cacheKey)) {
		cache.delete(cacheKey);
	} else if (cache.size >= MAX_SUMMARY_CACHE_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(cacheKey, text);
	return text;
}

async function readSessionTitleMap(ctx: NshHostContext): Promise<Map<string, string>> {
	const metas = (await ctx.backend.sessions?.listAllSessions().catch(() => [])) ?? [];
	const titles = new Map<string, string>();
	for (const meta of metas) {
		const rawName = meta.name?.trim() || (meta as { title?: string }).title?.trim() || "";
		if (meta.sessionId && rawName && rawName !== "Untitled session") {
			titles.set(meta.sessionId, rawName);
		}
	}
	return titles;
}

async function listMemoryProposals(
	ctx: NshHostContext,
	summaryCache: Map<string, string>,
): Promise<MemoryProposal[]> {
	const pending = ctx.backend.decisionFeedback?.listPendingMemoryProposals() ?? [];
	if (pending.length === 0) return [];
	const sessionTitles = await readSessionTitleMap(ctx);
	return Promise.all(
		pending.map(async (p): Promise<MemoryProposal> => {
			const rawSummary = p.suggestedContent ?? "";
			const summary = await polishProposalSummary(ctx, summaryCache, p.traceId, rawSummary);
			const sessionTitle = p.sessionId ? sessionTitles.get(p.sessionId) : undefined;
			return {
				id: p.traceId,
				sourcePath: p.sessionId ?? "",
				...(sessionTitle ? { sourceSessionTitle: sessionTitle } : {}),
				title: p.suggestedTitle ?? rawSummary.slice(0, 80) ?? p.traceId,
				summary,
				suggestedScope: inferProposalScope(p),
				status: "pending",
			};
		}),
	);
}

async function resolveMemoryProposal(
	ctx: NshHostContext,
	rawId: unknown,
	rawAction: unknown,
	rawOptions: unknown,
): Promise<MemoryItem | null> {
	const id = String(rawId ?? "");
	const action = String(rawAction ?? "");
	const opts: ResolveProposalOptions =
		typeof rawOptions === "string"
			? { projectCwd: rawOptions }
			: ((rawOptions ?? {}) as ResolveProposalOptions);
	const proposals = ctx.backend.decisionFeedback?.listPendingMemoryProposals() ?? [];
	const found = proposals.find((p) => p.traceId === id);

	if (!found || !["dismiss", "accept_global", "accept_project"].includes(action))
		throw new NshHostError("INVALID_ARGS", "Invalid proposal or action");
	if (action === "dismiss") {
		await ctx.backend.decisionFeedback?.resolveDecisionOutcome("memory-write-gate.v1", id, {
			userAction: "dismissed",
		});
		if (found.sessionId) ctx.telemetry?.recordProposalOutcome(found.sessionId, "memory", "dismissed");
		return null;
	}

	const scope = action === "accept_global" ? "global" : "project";
	const title = opts.editedTitle ?? found.suggestedTitle ?? "Accepted memory";
	const content = opts.editedContent ?? found.suggestedContent ?? "";
	const cwd =
		scope === "global"
			? opts.projectCwd?.trim() || found.cwd?.trim() || ctx.defaultCwd
			: opts.projectCwd !== undefined
				? opts.projectCwd
				: (found.cwd ?? "");

	const saved = await upsert(ctx, { scope, title, content, projectCwd: cwd });
	await ctx.backend.decisionFeedback?.resolveDecisionOutcome("memory-write-gate.v1", id, {
		userAction: "accepted",
	});
	if (found.sessionId) ctx.telemetry?.recordProposalOutcome(found.sessionId, "memory", "adopted");
	return saved;
}

export function createMemoryHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const summaryCache = new Map<string, string>();
	return {
		"memory.upsert": (raw) => upsert(ctx, raw),
		"memory.list": async (rawScope, rawProjectCwd): Promise<MemoryItem[]> => {
			const scope = rawScope === "project" || rawScope === "global" ? rawScope : undefined;
			if (rawProjectCwd !== undefined && rawProjectCwd !== null) {
				const rawCwd = String(rawProjectCwd).trim();
				if (!rawCwd) throw new NshHostError("INVALID_PATH", "Invalid memory project path");
				if (rawCwd !== "*") {
					const cwd = await resolveMemoryCwd(ctx, rawCwd);
					return listFromSingleCwd(ctx, cwd, scope);
				}
			}
			return listAcrossProjects(ctx, scope);
		},
		"memory.remove": async (rawId, rawProjectCwd): Promise<void> => {
			const id = String(rawId ?? "");
			const mem = ctx.backend.memory;
			if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
			const ref = decodeRefId(id);
			if (!ref) throw new NshHostError("INVALID_ARGS", `Invalid memory ref id: ${id}`);
			const target =
				rawProjectCwd === undefined || rawProjectCwd === null ? ctx.defaultCwd : String(rawProjectCwd);
			const cwd = await resolveMemoryCwd(ctx, target);
			await mem.delete(cwd, ref);
		},
		"memory.listProposals": () => listMemoryProposals(ctx, summaryCache),
		"memory.resolveProposal": (rawId, rawAction, rawOptions) =>
			resolveMemoryProposal(ctx, rawId, rawAction, rawOptions),
	};
}

function normalizeTitle(value: string): string {
	return value.replaceAll(/\s+/g, " ").trim().normalize("NFC");
}

function normalizeContent(value: string): string {
	return value.replaceAll(/\r\n?/g, "\n").trim().normalize("NFC");
}

async function upsert(ctx: NshHostContext, rawItem: unknown): Promise<MemoryItem> {
	const input = (rawItem ?? {}) as Omit<MemoryItem, "id" | "updatedAt"> & { id?: string };
	const scope = input.scope === "global" ? "global" : "project";
	const rawCwd =
		scope === "global" ? input.projectCwd?.trim() || ctx.defaultCwd : (input.projectCwd ?? ctx.defaultCwd);
	const cwd = await resolveMemoryCwd(ctx, rawCwd);
	const title = String(input.title ?? "").trim();
	const content = String(input.content ?? "");
	if (!title) throw new NshHostError("INVALID_ARGS", "Memory title is required");

	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	const existingRef = input.id ? decodeRefId(input.id) : null;
	if (input.id && existingRef?.layer !== scope) throw new NshHostError("INVALID_ARGS", "Invalid memory id");
	if (existingRef) await mem.edit(cwd, existingRef, { title, body: content });
	const ref =
		existingRef ??
		(await mem.create(cwd, { layer: scope, kind: "note", claim: "judgment", title, body: content })).ref;
	try {
		const saved = (await listFromSingleCwd(ctx, cwd, scope)).find((item) => item.id === encodeRefId(ref));
		if (
			!saved ||
			normalizeTitle(saved.title) !== normalizeTitle(title) ||
			normalizeContent(saved.content) !== normalizeContent(content)
		)
			throw new Error("Memory write verification failed");
		return saved;
	} catch (error) {
		if (!existingRef) await mem.delete?.(cwd, ref)?.catch(() => undefined);
		throw error;
	}
}

async function listFromSingleCwd(
	ctx: NshHostContext,
	cwd: string,
	scope?: "project" | "global",
): Promise<MemoryItem[]> {
	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	const entries = await mem.entries(cwd);
	const all = [...(entries.project ?? []), ...(entries.global ?? [])].map(
		(entry): MemoryItem => ({
			id: encodeRefId(entry.ref),
			scope: entry.layer,
			title: entry.title,
			content: entry.body,
			...(entry.layer === "project" ? { projectCwd: cwd } : {}),
			updatedAt: entry.updatedAt ?? entry.createdAt ?? Date.now(),
		}),
	);
	return scope ? all.filter((item) => item.scope === scope) : all;
}

async function listAcrossProjects(ctx: NshHostContext, scope?: "project" | "global"): Promise<MemoryItem[]> {
	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	if (scope === "global") {
		const cwd = await resolveMemoryCwd(ctx, ctx.defaultCwd);
		return listFromSingleCwd(ctx, cwd, "global");
	}
	const roots = await allowedMemoryRoots(ctx);
	const targets = roots.length > 0 ? roots : [await resolveMemoryCwd(ctx, ctx.defaultCwd)];
	const projectItems: MemoryItem[] = [];
	const globalItems: MemoryItem[] = [];
	const seenProject = new Set<string>();
	const seenGlobal = new Set<string>();

	for (const root of targets) {
		const entries = await mem.entries(root).catch(() => null);
		if (!entries) continue;
		for (const entry of entries.project ?? []) {
			const id = encodeRefId(entry.ref);
			const key = `${root}::${id}`;
			if (seenProject.has(key)) continue;
			seenProject.add(key);
			projectItems.push({
				id,
				scope: "project",
				title: entry.title,
				content: entry.body,
				projectCwd: root,
				updatedAt: entry.updatedAt ?? entry.createdAt ?? Date.now(),
			});
		}
		if (scope === "project") continue;
		for (const entry of entries.global ?? []) {
			const id = encodeRefId(entry.ref);
			if (seenGlobal.has(id)) continue;
			seenGlobal.add(id);
			globalItems.push({
				id,
				scope: "global",
				title: entry.title,
				content: entry.body,
				updatedAt: entry.updatedAt ?? entry.createdAt ?? Date.now(),
			});
		}
	}
	return scope === "project" ? projectItems : [...projectItems, ...globalItems];
}
