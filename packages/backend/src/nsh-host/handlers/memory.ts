import type { MemoryEntryRef } from "@drone/shared";
import {
	type MemoryItem,
	type MemoryProposal,
	type NshHostContext,
	NshHostError,
	type ResolveProposalOptions,
	type RpcHandler,
} from "../types";
import { workspacePath } from "./workspace";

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
	if (kind === "obs") {
		const num = Number(value);
		if (Number.isInteger(num)) return { kind: "observation", layer, id: num };
	}
	return null;
}

export function createMemoryHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		"memory.upsert": (raw) => upsert(ctx, raw),
		"memory.list": async (rawScope, rawProjectCwd): Promise<MemoryItem[]> => {
			const scope = rawScope === "project" || rawScope === "global" ? rawScope : undefined;
			const projectCwd =
				typeof rawProjectCwd === "string" && rawProjectCwd.trim() ? rawProjectCwd : undefined;
			return listFromPort(ctx, scope, projectCwd);
		},

		"memory.remove": async (rawId): Promise<void> => {
			const id = String(rawId ?? "");
			const mem = ctx.backend.memory;
			if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
			const ref = decodeRefId(id);
			if (!ref) throw new NshHostError("INVALID_ARGS", `Invalid memory ref id: ${id}`);
			await mem.delete(ctx.defaultCwd, ref);
		},

		"memory.listProposals": async (): Promise<MemoryProposal[]> => {
			const pending = ctx.backend.decisionFeedback?.listPendingMemoryProposals() ?? [];
			return pending.map((p) => ({
				id: p.traceId,
				sourcePath: p.sessionId ?? "",
				title: p.suggestedTitle ?? p.suggestedContent?.slice(0, 80) ?? p.traceId,
				summary: p.suggestedContent ?? "",
				suggestedScope: "project",
				status: "pending",
			}));
		},

		"memory.resolveProposal": async (rawId, rawAction, rawOptions): Promise<MemoryItem | null> => {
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
				return null;
			}

			const scope = action === "accept_global" ? "global" : "project";
			const title = opts.editedTitle ?? found.suggestedTitle ?? "Accepted memory";
			const content = opts.editedContent ?? found.suggestedContent ?? "";
			const cwd = opts.projectCwd ?? found.cwd;

			const saved = await upsert(ctx, { scope, title, content, projectCwd: cwd });
			await ctx.backend.decisionFeedback?.resolveDecisionOutcome("memory-write-gate.v1", id, {
				userAction: "accepted",
			});
			return saved;
		},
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
	const cwd = await workspacePath(ctx, input.projectCwd ?? ctx.defaultCwd);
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
		const saved = (await listFromPort(ctx, scope, cwd)).find((item) => item.id === encodeRefId(ref));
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
async function listFromPort(
	ctx: NshHostContext,
	scope?: "project" | "global",
	projectCwd?: string,
): Promise<MemoryItem[]> {
	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	const cwd = await workspacePath(ctx, projectCwd ?? ctx.defaultCwd);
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
