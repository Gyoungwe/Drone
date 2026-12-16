import type { MemoryEntryRef } from "@drone/shared";
import { normalizeHostAlias } from "../../extensions/ask-user-memory-proposal";
import { resolveGlobalMemoryDir } from "../../services/memory-global-dir";
import {
	type MemoryItem,
	type MemoryProposal,
	type MemoryProposalType,
	type NshHostContext,
	NshHostError,
	type ResolveProposalOptions,
} from "../types";
import {
	areSameProjectPaths,
	inferProposalScope,
	normalizeAbsoluteCwd,
	normalizeProposalBasis,
	normalizeProposalLayer,
	normalizeProposalType,
	normalizeUserQuote,
} from "./memory-proposal-fields";

export { inferProposalScope, normalizeProposalLayer, normalizeProposalType };

const FASTBRAIN_OUTCOME_TOPIC = "pi-fastbrain:outcome/v1";
const MAX_IDEMPOTENCY_ENTRIES = 500;

export type PendingProposalItem = ReturnType<
	NonNullable<NshHostContext["backend"]["decisionFeedback"]>["listPendingMemoryProposals"]
>[number];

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
		const sourceSessionId = p.sourceSessionId?.trim() || p.sessionId?.trim() || undefined;
		const sessionTitle = sourceSessionId ? sessionTitles.get(sourceSessionId) : undefined;
		const sourceProjectCwd = normalizeAbsoluteCwd(p.sourceProjectCwd) ?? normalizeAbsoluteCwd(p.cwd);
		const basis = normalizeProposalBasis(p.basis);
		const userQuote = normalizeUserQuote(p.userQuote);
		const suggestedType = normalizeProposalType(p.suggestedType);
		const suggestedLayer = normalizeProposalLayer(p.suggestedLayer);
		const suggestedScope = inferProposalScope(p);
		const host = suggestedType === "reference" ? normalizeHostAlias(p.host) : undefined;
		return {
			id: p.traceId,
			sourcePath: sourceSessionId ?? "",
			...(sourceSessionId ? { sourceSessionId } : {}),
			...(sessionTitle ? { sourceSessionTitle: sessionTitle } : {}),
			...(sourceProjectCwd ? { sourceProjectCwd } : {}),
			title: p.suggestedTitle ?? summary.slice(0, 80) ?? p.traceId,
			summary,
			...(basis ? { basis } : {}),
			...(userQuote ? { userQuote } : {}),
			suggestedScope,
			...(suggestedLayer ? { suggestedLayer } : {}),
			...(suggestedType ? { suggestedType } : {}),
			...(host ? { host } : {}),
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
			host?: string;
		},
	) => Promise<MemoryItem>;
}

/**
 * In-process idempotency tracker for `memory.resolveProposal`.
 * Deduplicates both concurrent double-clicks (in-flight lock) and repeated calls
 * after completion, scoped strictly per `proposalId` so an `idempotencyKey` reused
 * across different proposals can never hijack or swallow another proposal.
 */
export class ProposalResolutionIdempotency {
	private readonly inFlight = new Map<string, Promise<MemoryItem | null>>();
	private readonly completed = new Map<string, MemoryItem | null>();

	private rememberCompleted(key: string, result: MemoryItem | null): void {
		if (this.completed.size >= MAX_IDEMPOTENCY_ENTRIES && !this.completed.has(key)) {
			const oldest = this.completed.keys().next().value;
			if (oldest !== undefined) this.completed.delete(oldest);
		}
		this.completed.set(key, result);
	}

	run(
		proposalId: string,
		_idempotencyKey: string | undefined,
		execute: () => Promise<MemoryItem | null>,
	): Promise<MemoryItem | null> {
		const key = `proposal:${proposalId}`;
		const pending = this.inFlight.get(key);
		if (pending) return pending;
		if (this.completed.has(key)) return Promise.resolve(this.completed.get(key) ?? null);
		const task = execute()
			.then((result) => {
				this.rememberCompleted(key, result);
				return result;
			})
			.finally(() => {
				if (this.inFlight.get(key) === task) this.inFlight.delete(key);
			});
		this.inFlight.set(key, task);
		return task;
	}
}

interface PiCoreResolveParams {
	readonly ctx: NshHostContext;
	readonly deps: ProposalResolveDeps;
	readonly resolveViaPiCore: NonNullable<NonNullable<NshHostContext["backend"]["memory"]>["resolveProposal"]>;
	readonly found: PendingProposalItem;
	readonly choice: "project" | "global" | "discard";
	readonly cwd: string;
	readonly sourceProjectCwd?: string;
	readonly gateTraceId?: string;
	readonly opts: ResolveProposalOptions;
	readonly suggestedType?: MemoryProposalType;
	readonly suggestedLayer?: "project" | "global";
	readonly host?: string;
	readonly idempotencyKey?: string;
}

async function resolveProposalViaPiCore(p: PiCoreResolveParams): Promise<MemoryItem | null> {
	const { ctx, deps, found, choice, cwd, opts, suggestedType, suggestedLayer, host } = p;
	const emittedOutcomes: Array<{ traceId: string; userAction: "accepted" | "edited" | "rejected" }> = [];
	const basis = normalizeProposalBasis(found.basis);
	const userQuote = normalizeUserQuote(found.userQuote);
	const sourceSessionId = found.sourceSessionId?.trim() || found.sessionId?.trim() || undefined;
	let result: Awaited<ReturnType<typeof p.resolveViaPiCore>>;
	try {
		result = await p.resolveViaPiCore({
			proposal: {
				traceId: found.traceId,
				...(p.gateTraceId ? { gateTraceId: p.gateTraceId } : {}),
				name: found.suggestedTitle ?? "Accepted memory",
				body: found.suggestedContent ?? "",
				...(basis ? { basis } : {}),
				...(userQuote ? { userQuote } : {}),
				...(sourceSessionId ? { sourceSessionId } : {}),
				...(p.sourceProjectCwd ? { sourceProjectCwd: p.sourceProjectCwd } : {}),
				...(suggestedType ? { suggestedType } : {}),
				...(suggestedLayer ? { suggestedLayer } : {}),
				...(host ? { host } : {}),
			},
			choice,
			projectPath: cwd,
			globalDir: resolveGlobalMemoryDir({ agentDir: ctx.agentDir }),
			...(suggestedType ? { type: suggestedType } : {}),
			...(opts.editedTitle !== undefined ? { editedName: opts.editedTitle } : {}),
			...(opts.editedContent !== undefined ? { editedBody: opts.editedContent } : {}),
			...(p.idempotencyKey ? { idempotencyKey: p.idempotencyKey } : {}),
			appendResolution: () => found.resolve?.(choice),
			events: {
				emit: (topic, payload) => {
					const parsed = parseEmittedOutcome(topic, payload);
					if (parsed) emittedOutcomes.push(parsed);
				},
			},
		});
	} catch (error) {
		if ((error as { code?: unknown })?.code === "SOURCE_PROJECT_MISMATCH") {
			throw new NshHostError(
				"SOURCE_PROJECT_MISMATCH",
				error instanceof Error ? error.message : "Proposal target project does not match source project",
			);
		}
		throw error;
	}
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
			...(suggestedType ? { type: suggestedType } : {}),
			...(host ? { host } : {}),
			updatedAt: Date.now(),
		}
	);
}

async function resolveProposalTargetCwd(
	ctx: NshHostContext,
	deps: ProposalResolveDeps,
	found: PendingProposalItem,
	choice: "project" | "global" | "discard",
	opts: ResolveProposalOptions,
): Promise<{ readonly cwd: string; readonly sourceProjectCwd?: string }> {
	const rawSourceCwd = normalizeAbsoluteCwd(found.sourceProjectCwd) ?? normalizeAbsoluteCwd(found.cwd);
	if (choice === "discard") {
		return {
			cwd: rawSourceCwd || found.cwd?.trim() || ctx.defaultCwd,
			...(rawSourceCwd ? { sourceProjectCwd: rawSourceCwd } : {}),
		};
	}
	if (choice === "global") {
		const rawCwd = opts.projectCwd?.trim() || rawSourceCwd || found.cwd?.trim() || ctx.defaultCwd;
		return {
			cwd: await deps.resolveMemoryCwd(ctx, rawCwd),
			...(rawSourceCwd ? { sourceProjectCwd: rawSourceCwd } : {}),
		};
	}
	if (rawSourceCwd) {
		const lockedCwd = await deps.resolveMemoryCwd(ctx, rawSourceCwd);
		if (opts.projectCwd !== undefined) {
			const requestedCwd = await deps.resolveMemoryCwd(ctx, opts.projectCwd);
			if (!(await areSameProjectPaths(lockedCwd, requestedCwd))) {
				throw new NshHostError(
					"SOURCE_PROJECT_MISMATCH",
					`Proposal is locked to source project ${lockedCwd} and cannot be saved to ${requestedCwd}`,
				);
			}
		}
		return { cwd: lockedCwd, sourceProjectCwd: lockedCwd };
	}
	return { cwd: await deps.resolveMemoryCwd(ctx, opts.projectCwd ?? found.cwd ?? "") };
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
	const host = suggestedType === "reference" ? normalizeHostAlias(opts.host ?? found.host) : undefined;
	const { cwd, sourceProjectCwd } = await resolveProposalTargetCwd(ctx, deps, found, choice, opts);
	const resolveViaPiCore = ctx.backend.memory?.resolveProposal;
	let saved: MemoryItem | null = null;
	if (resolveViaPiCore) {
		saved = await resolveProposalViaPiCore({
			ctx,
			deps,
			resolveViaPiCore,
			found,
			choice,
			cwd,
			sourceProjectCwd,
			gateTraceId,
			opts,
			suggestedType,
			suggestedLayer,
			host,
			idempotencyKey,
		});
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
			...(host ? { host } : {}),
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
