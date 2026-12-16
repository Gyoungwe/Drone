import type { MemoryEntryRef } from "@drone/shared";
import { resolveGlobalMemoryDir } from "../../services/memory-global-dir";
import {
	type MemoryItem,
	type MemoryProposal,
	type MemoryProposalType,
	type NshHostContext,
	NshHostError,
	type ResolveProposalOptions,
} from "../types";

const FASTBRAIN_OUTCOME_TOPIC = "pi-fastbrain:outcome/v1";
const GLOBAL_SCOPE_HINT =
	/\b(global|all projects|cross-project|user preference|always use|default style)\b|跨项目|全局|通用偏好|默认规则|默认使用/i;
const VALID_PROPOSAL_TYPES = new Set<MemoryProposalType>(["user", "feedback", "project", "reference"]);
const MAX_IDEMPOTENCY_ENTRIES = 500;

export type PendingProposalItem = ReturnType<
	NonNullable<NshHostContext["backend"]["decisionFeedback"]>["listPendingMemoryProposals"]
>[number];

export function normalizeProposalType(value: unknown): MemoryProposalType | undefined {
	return typeof value === "string" && VALID_PROPOSAL_TYPES.has(value as MemoryProposalType)
		? (value as MemoryProposalType)
		: undefined;
}

export function normalizeProposalLayer(value: unknown): "project" | "global" | undefined {
	return value === "project" || value === "global" ? value : undefined;
}

export function inferProposalScope(proposal: {
	readonly cwd?: string;
	readonly suggestedTitle?: string;
	readonly suggestedContent?: string;
	readonly suggestedLayer?: unknown;
	readonly suggestedScope?: unknown;
	readonly scope?: unknown;
	readonly layer?: unknown;
}): "project" | "global" {
	for (const candidate of [
		proposal.suggestedLayer,
		proposal.suggestedScope,
		proposal.scope,
		proposal.layer,
	]) {
		if (candidate === "global" || candidate === "project") return candidate;
	}
	if (!proposal.cwd?.trim()) return "global";
	const text = `${proposal.suggestedTitle ?? ""}\n${proposal.suggestedContent ?? ""}`;
	return GLOBAL_SCOPE_HINT.test(text) ? "global" : "project";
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

export async function listMemoryProposals(ctx: NshHostContext): Promise<MemoryProposal[]> {
	const pending = ctx.backend.decisionFeedback?.listPendingMemoryProposals() ?? [];
	if (pending.length === 0) return [];
	const sessionTitles = await readSessionTitleMap(ctx);
	return pending.map((p): MemoryProposal => {
		const summary = p.suggestedContent ?? "";
		const sessionTitle = p.sessionId ? sessionTitles.get(p.sessionId) : undefined;
		const suggestedType = normalizeProposalType(p.suggestedType);
		const suggestedLayer = normalizeProposalLayer(p.suggestedLayer);
		const suggestedScope = inferProposalScope(p);
		return {
			id: p.traceId,
			sourcePath: p.sessionId ?? "",
			...(sessionTitle ? { sourceSessionTitle: sessionTitle } : {}),
			title: p.suggestedTitle ?? summary.slice(0, 80) ?? p.traceId,
			summary,
			suggestedScope,
			...(suggestedLayer ? { suggestedLayer } : {}),
			...(suggestedType ? { suggestedType } : {}),
			status: "pending",
		};
	});
}

export interface ProposalResolveDeps {
	readonly encodeRefId: (ref: MemoryEntryRef) => string;
	readonly resolveMemoryCwd: (ctx: NshHostContext, rawPath: string) => Promise<string>;
	readonly listFromSingleCwd: (
		ctx: NshHostContext,
		cwd: string,
		scope?: "project" | "global",
	) => Promise<MemoryItem[]>;
	readonly upsert: (
		ctx: NshHostContext,
		rawItem: {
			scope: "project" | "global";
			title: string;
			content: string;
			projectCwd?: string;
			type?: MemoryProposalType;
		},
	) => Promise<MemoryItem>;
}

/**
 * In-process idempotency tracker for `memory.resolveProposal`.
 * Deduplicates both concurrent double-clicks (in-flight lock) and repeated calls
 * after completion, keyed by `proposalId` and optional `idempotencyKey`.
 */
export class ProposalResolutionIdempotency {
	private readonly inFlight = new Map<string, Promise<MemoryItem | null>>();
	private readonly completed = new Map<string, MemoryItem | null>();

	private keysOf(proposalId: string, idempotencyKey?: string): string[] {
		const keys = [`proposal:${proposalId}`];
		const cleanKey = idempotencyKey?.trim();
		if (cleanKey) keys.push(`key:${cleanKey}`);
		return keys;
	}

	private rememberCompleted(keys: readonly string[], result: MemoryItem | null): void {
		for (const key of keys) {
			if (this.completed.size >= MAX_IDEMPOTENCY_ENTRIES && !this.completed.has(key)) {
				const oldest = this.completed.keys().next().value;
				if (oldest !== undefined) this.completed.delete(oldest);
			}
			this.completed.set(key, result);
		}
	}

	run(
		proposalId: string,
		idempotencyKey: string | undefined,
		execute: () => Promise<MemoryItem | null>,
	): Promise<MemoryItem | null> {
		const keys = this.keysOf(proposalId, idempotencyKey);
		for (const key of keys) {
			const pending = this.inFlight.get(key);
			if (pending) return pending;
		}
		for (const key of keys) {
			if (this.completed.has(key)) return Promise.resolve(this.completed.get(key) ?? null);
		}
		const task = execute()
			.then((result) => {
				this.rememberCompleted(keys, result);
				return result;
			})
			.finally(() => {
				for (const key of keys) {
					if (this.inFlight.get(key) === task) this.inFlight.delete(key);
				}
			});
		for (const key of keys) this.inFlight.set(key, task);
		return task;
	}
}

async function resolveProposalViaPiCore(
	ctx: NshHostContext,
	deps: ProposalResolveDeps,
	resolveViaPiCore: NonNullable<NonNullable<NshHostContext["backend"]["memory"]>["resolveProposal"]>,
	found: PendingProposalItem,
	choice: "project" | "global" | "discard",
	cwd: string,
	gateTraceId: string | undefined,
	opts: ResolveProposalOptions,
	suggestedType: MemoryProposalType | undefined,
	suggestedLayer: "project" | "global" | undefined,
	idempotencyKey: string | undefined,
): Promise<MemoryItem | null> {
	const emittedOutcomes: Array<{ traceId: string; userAction: "accepted" | "edited" | "rejected" }> = [];
	const result = await resolveViaPiCore({
		proposal: {
			traceId: found.traceId,
			...(gateTraceId ? { gateTraceId } : {}),
			name: found.suggestedTitle ?? "Accepted memory",
			body: found.suggestedContent ?? "",
			...(suggestedType ? { suggestedType } : {}),
			...(suggestedLayer ? { suggestedLayer } : {}),
		},
		choice,
		projectPath: cwd,
		globalDir: resolveGlobalMemoryDir({ agentDir: ctx.agentDir }),
		...(opts.editedTitle !== undefined ? { editedName: opts.editedTitle } : {}),
		...(opts.editedContent !== undefined ? { editedBody: opts.editedContent } : {}),
		...(idempotencyKey ? { idempotencyKey } : {}),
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
		? deps.encodeRefId({ kind: "file", layer: result.saved.layer, file: result.saved.file })
		: null;
	const listed = savedRef
		? (await deps.listFromSingleCwd(ctx, cwd, choice)).find((item) => item.id === savedRef)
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

async function executeProposalResolution(
	ctx: NshHostContext,
	deps: ProposalResolveDeps,
	found: PendingProposalItem,
	choice: "project" | "global" | "discard",
	opts: ResolveProposalOptions,
	idempotencyKey: string | undefined,
): Promise<MemoryItem | null> {
	const gateTraceId =
		typeof found.gateTraceId === "string" && found.gateTraceId.trim() ? found.gateTraceId.trim() : undefined;
	const suggestedType =
		normalizeProposalType(opts.suggestedType) ?? normalizeProposalType(found.suggestedType);
	const suggestedLayer = normalizeProposalLayer(found.suggestedLayer);
	const rawCwd =
		choice === "global"
			? opts.projectCwd?.trim() || found.cwd?.trim() || ctx.defaultCwd
			: choice === "project"
				? (opts.projectCwd ?? found.cwd ?? "")
				: found.cwd?.trim() || ctx.defaultCwd;
	const cwd = choice === "discard" ? rawCwd : await deps.resolveMemoryCwd(ctx, rawCwd);
	const resolveViaPiCore = ctx.backend.memory?.resolveProposal;
	let saved: MemoryItem | null = null;
	if (resolveViaPiCore) {
		saved = await resolveProposalViaPiCore(
			ctx,
			deps,
			resolveViaPiCore,
			found,
			choice,
			cwd,
			gateTraceId,
			opts,
			suggestedType,
			suggestedLayer,
			idempotencyKey,
		);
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
		saved = await deps.upsert(ctx, {
			scope: choice,
			title,
			content,
			projectCwd: cwd,
			...(suggestedType ? { type: suggestedType } : {}),
		});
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

export async function resolveMemoryProposal(
	ctx: NshHostContext,
	deps: ProposalResolveDeps,
	idempotency: ProposalResolutionIdempotency,
	rawId: unknown,
	rawAction: unknown,
	rawOptions: unknown,
): Promise<MemoryItem | null> {
	const id = String(rawId ?? "");
	const action = String(rawAction ?? "");
	if (!id || !["dismiss", "accept_global", "accept_project"].includes(action))
		throw new NshHostError("INVALID_ARGS", "Invalid proposal or action");
	const opts: ResolveProposalOptions =
		typeof rawOptions === "string"
			? { projectCwd: rawOptions }
			: ((rawOptions ?? {}) as ResolveProposalOptions);
	const idempotencyKey =
		typeof opts.idempotencyKey === "string" && opts.idempotencyKey.trim()
			? opts.idempotencyKey.trim()
			: undefined;

	return idempotency.run(id, idempotencyKey, async () => {
		const found = (ctx.backend.decisionFeedback?.listPendingMemoryProposals() ?? []).find(
			(p) => p.traceId === id,
		);
		if (!found) throw new NshHostError("INVALID_ARGS", "Invalid proposal or action");
		const choice = action === "dismiss" ? "discard" : action === "accept_global" ? "global" : "project";
		return executeProposalResolution(ctx, deps, found, choice, opts, idempotencyKey);
	});
}
