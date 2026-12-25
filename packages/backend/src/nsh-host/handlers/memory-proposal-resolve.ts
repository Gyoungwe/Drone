import type { MemoryEntryRef } from "@drone/shared";
import { normalizeHostAlias } from "../../extensions/ask-user-memory-proposal";
import { resolveGlobalMemoryDir } from "../../services/memory-global-dir";
import {
	type MemoryItem,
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
	normalizeSessionId,
	normalizeUserQuote,
} from "./memory-proposal-fields";
import {
	assertExpectedProposalSession,
	type CompletedProposalResolution,
	listMemoryProposals,
	type PendingProposalRecord,
	ProposalResolutionIdempotency,
	recordAcceptedProposalReceipt,
} from "./memory-proposal-scope";

export {
	inferProposalScope,
	listMemoryProposals,
	normalizeProposalLayer,
	normalizeProposalType,
	ProposalResolutionIdempotency,
};

const FASTBRAIN_OUTCOME_TOPIC = "pi-fastbrain:outcome/v1";

export type PendingProposalItem = PendingProposalRecord;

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

export interface ProposalResolveDeps {
	readonly encodeRefId: (ref: MemoryEntryRef) => string;
	readonly resolveMemoryCwd: (ctx: NshHostContext, rawPath: string) => Promise<string>;
	readonly listFromSingleCwd: (
		ctx: NshHostContext,
		cwd: string | null,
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
type CompletedResolution = CompletedProposalResolution<MemoryItem>;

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

interface PiCoreResolutionOutcome {
	readonly item: MemoryItem | null;
	readonly file?: string;
	readonly revisionId?: number | string;
	readonly idempotent?: boolean;
}

function extractFileFromId(id: string, layer: "project" | "global", fallback: string): string {
	const prefix = `file:${layer}:`;
	return id.startsWith(prefix) ? id.slice(prefix.length) : fallback;
}

function buildPiCoreProposalPayload(p: PiCoreResolveParams) {
	const { found, suggestedType, suggestedLayer, host } = p;
	const basis = normalizeProposalBasis(found.basis);
	const userQuote = normalizeUserQuote(found.userQuote);
	const sourceSessionId = found.legacyUnscoped
		? undefined
		: (normalizeSessionId(found.sourceSessionId) ?? normalizeSessionId(found.sessionId));
	const resolutionKey = normalizeSessionId(found.resolutionKey);
	return {
		traceId: found.traceId,
		...(p.gateTraceId ? { gateTraceId: p.gateTraceId } : {}),
		...(resolutionKey ? { resolutionKey } : {}),
		name: found.suggestedTitle ?? "Accepted memory",
		body: found.suggestedContent ?? "",
		...(basis ? { basis } : {}),
		...(userQuote ? { userQuote } : {}),
		...(sourceSessionId ? { sourceSessionId } : {}),
		...(p.sourceProjectCwd ? { sourceProjectCwd: p.sourceProjectCwd } : {}),
		...(suggestedType ? { suggestedType } : {}),
		...(suggestedLayer ? { suggestedLayer } : {}),
		...(host ? { host } : {}),
	};
}

async function resolveProposalViaPiCore(p: PiCoreResolveParams): Promise<PiCoreResolutionOutcome> {
	const { ctx, deps, found, choice, cwd, opts, suggestedType, host } = p;
	const emittedOutcomes: Array<{ traceId: string; userAction: "accepted" | "edited" | "rejected" }> = [];
	let result: Awaited<ReturnType<typeof p.resolveViaPiCore>>;
	try {
		result = await p.resolveViaPiCore({
			proposal: buildPiCoreProposalPayload(p),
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
	if (choice === "discard") return { item: null };
	const savedRef = result.saved
		? deps.encodeRefId({ kind: "file", layer: result.saved.layer, file: result.saved.file })
		: null;
	const listed = savedRef
		? (await deps.listFromSingleCwd(ctx, cwd || null, choice)).find((item) => item.id === savedRef)
		: undefined;
	const item = listed ?? {
		id: savedRef ?? `file:${choice}:${found.traceId}`,
		scope: choice,
		title: (opts.editedTitle ?? found.suggestedTitle ?? "Accepted memory").trim(),
		content: (opts.editedContent ?? found.suggestedContent ?? "").trim(),
		...(choice === "project" ? { projectCwd: cwd } : {}),
		...(suggestedType ? { type: suggestedType } : {}),
		...(host ? { host } : {}),
		updatedAt: Date.now(),
	};
	return {
		item,
		file: result.saved?.file ?? extractFileFromId(item.id, choice, `${found.traceId}.md`),
		...(result.saved?.revisionId !== undefined ? { revisionId: result.saved.revisionId } : {}),
		idempotent: (result as { idempotent?: boolean }).idempotent === true,
	};
}

async function resolveProposalTargetCwd(
	ctx: NshHostContext,
	deps: ProposalResolveDeps,
	found: PendingProposalItem,
	choice: "project" | "global" | "discard",
	opts: ResolveProposalOptions,
): Promise<{ readonly cwd: string; readonly sourceProjectCwd?: string }> {
	const rawSourceCwd = found.legacyUnscoped
		? normalizeAbsoluteCwd(found.sourceProjectCwd)
		: (normalizeAbsoluteCwd(found.sourceProjectCwd) ?? normalizeAbsoluteCwd(found.cwd));
	if (choice === "discard") {
		return {
			cwd: rawSourceCwd || found.cwd?.trim() || ctx.defaultCwd,
			...(rawSourceCwd ? { sourceProjectCwd: rawSourceCwd } : {}),
		};
	}
	if (choice === "global") {
		const resolved =
			opts.projectCwd !== undefined
				? await deps.resolveMemoryCwd(ctx, opts.projectCwd)
				: await deps
						.resolveMemoryCwd(ctx, rawSourceCwd || found.cwd?.trim() || ctx.defaultCwd)
						.catch(() => "");
		return { cwd: resolved, ...(rawSourceCwd ? { sourceProjectCwd: rawSourceCwd } : {}) };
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

async function persistAcceptedProposalReceipt(
	ctx: NshHostContext,
	found: PendingProposalItem,
	choice: "project" | "global",
	saved: MemoryItem,
	target: { cwd: string; sourceProjectCwd?: string; file?: string; revisionId?: number | string },
): Promise<void> {
	const receiptSessionId = found.legacyUnscoped
		? undefined
		: (normalizeSessionId(found.sourceSessionId) ?? normalizeSessionId(found.sessionId));
	const receiptProjectCwd = choice === "project" ? target.cwd : target.sourceProjectCwd;
	await recordAcceptedProposalReceipt(ctx, {
		...(receiptSessionId ? { sessionId: receiptSessionId } : {}),
		...(receiptProjectCwd ? { projectCwd: receiptProjectCwd } : {}),
		title: saved.title,
		layer: choice,
		file: target.file ?? extractFileFromId(saved.id, choice, `${found.traceId}.md`),
		...(target.revisionId !== undefined ? { revisionId: target.revisionId } : {}),
		proposalTraceId: found.traceId,
	});
}

async function resolveWithoutPiCore(
	ctx: NshHostContext,
	deps: ProposalResolveDeps,
	found: PendingProposalItem,
	choice: "project" | "global" | "discard",
	cwd: string,
	opts: ResolveProposalOptions,
	gateTraceId: string | undefined,
	suggestedType: MemoryProposalType | undefined,
	host: string | undefined,
): Promise<{ readonly item: MemoryItem | null; readonly file?: string }> {
	if (choice === "discard") {
		found.resolve?.("discard");
		if (gateTraceId)
			await ctx.backend.decisionFeedback?.resolveDecisionOutcome("memory-write-gate.v1", gateTraceId, {
				userAction: "rejected",
			});
		return { item: null };
	}
	const baseTitle = found.suggestedTitle ?? "Accepted memory";
	const baseContent = found.suggestedContent ?? "";
	const title = opts.editedTitle ?? baseTitle;
	const content = opts.editedContent ?? baseContent;
	const saved = await deps.upsert(ctx, {
		scope: choice,
		title,
		content,
		...(cwd ? { projectCwd: cwd } : {}),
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
	return { item: saved, file: extractFileFromId(saved.id, choice, `${found.traceId}.md`) };
}

async function executeProposalResolution(
	ctx: NshHostContext,
	deps: ProposalResolveDeps,
	found: PendingProposalItem,
	choice: "project" | "global" | "discard",
	opts: ResolveProposalOptions,
	idempotencyKey: string | undefined,
): Promise<CompletedResolution> {
	const gateTraceId = normalizeSessionId(found.gateTraceId);
	const suggestedType =
		normalizeProposalType(opts.suggestedType) ?? normalizeProposalType(found.suggestedType);
	const suggestedLayer = normalizeProposalLayer(found.suggestedLayer);
	const host = suggestedType === "reference" ? normalizeHostAlias(opts.host ?? found.host) : undefined;
	const { cwd, sourceProjectCwd } = await resolveProposalTargetCwd(ctx, deps, found, choice, opts);
	const resolveViaPiCore = ctx.backend.memory?.resolveProposal;
	const res: PiCoreResolutionOutcome = resolveViaPiCore
		? await resolveProposalViaPiCore({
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
			})
		: await resolveWithoutPiCore(ctx, deps, found, choice, cwd, opts, gateTraceId, suggestedType, host);
	if (res.item && choice !== "discard" && !res.idempotent) {
		await persistAcceptedProposalReceipt(ctx, found, choice, res.item, {
			cwd,
			sourceProjectCwd,
			file: res.file,
			revisionId: res.revisionId,
		});
	}
	if (found.sessionId)
		ctx.telemetry?.recordProposalOutcome(
			found.sessionId,
			"memory",
			choice === "discard" ? "dismissed" : "adopted",
		);
	return {
		result: res.item,
		ownerSessionId: found.legacyUnscoped ? undefined : normalizeSessionId(found.sourceSessionId),
	};
}

export async function resolveMemoryProposal(
	ctx: NshHostContext,
	deps: ProposalResolveDeps,
	idempotency: ProposalResolutionIdempotency<MemoryItem>,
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
	const expectedSessionId =
		opts.expectedSessionId !== undefined ? (normalizeSessionId(opts.expectedSessionId) ?? "") : undefined;
	if (expectedSessionId === "") {
		throw new NshHostError("SOURCE_SESSION_MISMATCH", "Invalid expectedSessionId for memory proposal");
	}

	return idempotency.run(
		id,
		idempotencyKey,
		async () => {
			const feedback = ctx.backend.decisionFeedback;
			const candidates = feedback?.listPendingMemoryProposals
				? expectedSessionId
					? feedback.listPendingMemoryProposals({ sessionId: expectedSessionId })
					: feedback.listPendingMemoryProposals()
				: [];
			const found = candidates.find((p) => p.traceId === id);
			if (!found) throw new NshHostError("INVALID_ARGS", "Invalid proposal or action");
			assertExpectedProposalSession(opts.expectedSessionId, found);
			const choice = action === "dismiss" ? "discard" : action === "accept_global" ? "global" : "project";
			return executeProposalResolution(ctx, deps, found, choice, opts, idempotencyKey);
		},
		expectedSessionId,
	);
}
