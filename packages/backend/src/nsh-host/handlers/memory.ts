import { join } from "node:path";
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

const FASTBRAIN_OUTCOME_TOPIC = "pi-fastbrain:outcome/v1";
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

async function listMemoryProposals(ctx: NshHostContext): Promise<MemoryProposal[]> {
	const pending = ctx.backend.decisionFeedback?.listPendingMemoryProposals() ?? [];
	if (pending.length === 0) return [];
	const sessionTitles = await readSessionTitleMap(ctx);
	return pending.map((p): MemoryProposal => {
		const summary = p.suggestedContent ?? "";
		const sessionTitle = p.sessionId ? sessionTitles.get(p.sessionId) : undefined;
		return {
			id: p.traceId,
			sourcePath: p.sessionId ?? "",
			...(sessionTitle ? { sourceSessionTitle: sessionTitle } : {}),
			title: p.suggestedTitle ?? summary.slice(0, 80) ?? p.traceId,
			summary,
			suggestedScope: inferProposalScope(p),
			status: "pending",
		};
	});
}

function parseEmittedOutcome(
	topic: string,
	payload: unknown,
): { readonly traceId: string; readonly userAction: "accepted" | "edited" | "rejected" } | null {
	if (topic !== FASTBRAIN_OUTCOME_TOPIC || !payload || typeof payload !== "object") return null;
	const data = payload as Record<string, unknown>;
	const traceId = typeof data.traceId === "string" ? data.traceId.trim() : "";
	const userAction = data.userAction;
	if (!traceId || (userAction !== "accepted" && userAction !== "edited" && userAction !== "rejected"))
		return null;
	return { traceId, userAction };
}

type PendingProposalItem = ReturnType<
	NonNullable<NshHostContext["backend"]["decisionFeedback"]>["listPendingMemoryProposals"]
>[number];

async function resolveProposalViaPiCore(
	ctx: NshHostContext,
	resolveViaPiCore: NonNullable<NonNullable<NshHostContext["backend"]["memory"]>["resolveProposal"]>,
	found: PendingProposalItem,
	choice: "project" | "global" | "discard",
	cwd: string,
	gateTraceId: string | undefined,
	opts: ResolveProposalOptions,
): Promise<MemoryItem | null> {
	const emittedOutcomes: Array<{ traceId: string; userAction: "accepted" | "edited" | "rejected" }> = [];
	const result = await resolveViaPiCore({
		proposal: {
			traceId: found.traceId,
			...(gateTraceId ? { gateTraceId } : {}),
			name: found.suggestedTitle ?? "Accepted memory",
			body: found.suggestedContent ?? "",
		},
		choice,
		projectPath: cwd,
		...(ctx.agentDir ? { globalDir: join(ctx.agentDir, "pi-core", "memory") } : {}),
		...(opts.editedTitle !== undefined ? { editedName: opts.editedTitle } : {}),
		...(opts.editedContent !== undefined ? { editedBody: opts.editedContent } : {}),
		appendResolution: () => found.resolve?.(choice),
		events: {
			emit: (topic, payload) => {
				const parsed = parseEmittedOutcome(topic, payload);
				if (parsed) emittedOutcomes.push(parsed);
			},
		},
	});
	for (const outcome of emittedOutcomes) {
		await ctx.backend.decisionFeedback?.resolveDecisionOutcome("memory-write-gate.v1", outcome.traceId, {
			userAction: outcome.userAction,
		});
	}
	if (choice === "discard") return null;
	const savedRef = result.saved
		? encodeRefId({ kind: "file", layer: result.saved.layer, file: result.saved.file })
		: null;
	const listed = savedRef
		? (await listFromSingleCwd(ctx, cwd, choice)).find((item) => item.id === savedRef)
		: undefined;
	return (
		listed ?? {
			id: savedRef ?? `file:${choice}:${found.traceId}`,
			scope: choice,
			title: (opts.editedTitle ?? found.suggestedTitle ?? "Accepted memory").trim(),
			content: (opts.editedContent ?? found.suggestedContent ?? "").trim(),
			...(choice === "project" ? { projectCwd: cwd } : {}),
			updatedAt: Date.now(),
		}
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
	const found = (ctx.backend.decisionFeedback?.listPendingMemoryProposals() ?? []).find(
		(p) => p.traceId === id,
	);
	if (!found || !["dismiss", "accept_global", "accept_project"].includes(action))
		throw new NshHostError("INVALID_ARGS", "Invalid proposal or action");

	const choice = action === "dismiss" ? "discard" : action === "accept_global" ? "global" : "project";
	const gateTraceId =
		typeof found.gateTraceId === "string" && found.gateTraceId.trim() ? found.gateTraceId.trim() : undefined;
	const rawCwd =
		choice === "global"
			? opts.projectCwd?.trim() || found.cwd?.trim() || ctx.defaultCwd
			: choice === "project"
				? (opts.projectCwd ?? found.cwd ?? "")
				: found.cwd?.trim() || ctx.defaultCwd;
	const cwd = choice === "discard" ? rawCwd : await resolveMemoryCwd(ctx, rawCwd);
	const resolveViaPiCore = ctx.backend.memory?.resolveProposal;
	let saved: MemoryItem | null = null;
	if (resolveViaPiCore) {
		saved = await resolveProposalViaPiCore(ctx, resolveViaPiCore, found, choice, cwd, gateTraceId, opts);
	} else if (choice === "discard") {
		found.resolve?.("discard");
		if (gateTraceId)
			await ctx.backend.decisionFeedback?.resolveDecisionOutcome("memory-write-gate.v1", gateTraceId, {
				userAction: "rejected",
			});
	} else {
		const baseTitle = found.suggestedTitle ?? "Accepted memory";
		const baseContent = found.suggestedContent ?? "";
		const title = opts.editedTitle ?? baseTitle;
		const content = opts.editedContent ?? baseContent;
		saved = await upsert(ctx, { scope: choice, title, content, projectCwd: cwd });
		found.resolve?.(choice);
		if (gateTraceId) {
			const userAction =
				title.trim() !== baseTitle.trim() || content.trim() !== baseContent.trim() ? "edited" : "accepted";
			await ctx.backend.decisionFeedback?.resolveDecisionOutcome("memory-write-gate.v1", gateTraceId, {
				userAction,
			});
		}
	}
	const outcome = choice === "discard" ? "dismissed" : "adopted";
	if (found.sessionId) ctx.telemetry?.recordProposalOutcome(found.sessionId, "memory", outcome);
	return saved;
}

export function createMemoryHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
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
		"memory.listProposals": () => listMemoryProposals(ctx),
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
