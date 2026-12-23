import { normalizeHostAlias } from "../../extensions/ask-user-memory-proposal";
import {
	appendProposalReceipt,
	memoryReceiptsPath,
	readMemoryReceipts,
} from "../../extensions/memory-receipts";
import {
	type MemoryProposal,
	type MemoryProposalListFilter,
	type NshHostContext,
	NshHostError,
	type RecentAcceptedMemory,
	type RecentAcceptedMemoryFilter,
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

const DEFAULT_RECENT_LIMIT = 20;
const MAX_RECENT_LIMIT = 100;
const MAX_IDEMPOTENCY_ENTRIES = 500;
const NON_ACCEPTED_ACTIONS = new Set(["delete", "forget", "remove", "discard", "dismiss", "undo"]);

export type PendingProposalRecord = ReturnType<
	NonNullable<NshHostContext["backend"]["decisionFeedback"]>["listPendingMemoryProposals"]
>[number];

export interface ParsedProposalFilter {
	readonly hasSessionFilter: boolean;
	readonly hasProjectFilter: boolean;
	readonly sessionId: string;
	readonly projectCwd: string;
	readonly includeLegacy?: boolean;
	readonly invalid: boolean;
}

export function parseProposalListFilter(rawFilter: unknown): ParsedProposalFilter | undefined {
	if (rawFilter === undefined || rawFilter === null) return undefined;
	if (typeof rawFilter !== "object" || Array.isArray(rawFilter)) {
		return { hasSessionFilter: false, hasProjectFilter: false, sessionId: "", projectCwd: "", invalid: true };
	}
	const obj = rawFilter as Record<string, unknown>;
	const hasSessionFilter = "sessionId" in obj && obj.sessionId !== undefined;
	const hasProjectFilter = "projectCwd" in obj && obj.projectCwd !== undefined;
	const sessionId = normalizeSessionId(obj.sessionId) ?? "";
	const projectCwd = normalizeAbsoluteCwd(obj.projectCwd) ?? "";
	const includeLegacy = typeof obj.includeLegacy === "boolean" ? obj.includeLegacy : undefined;
	return {
		hasSessionFilter,
		hasProjectFilter,
		sessionId,
		projectCwd,
		...(includeLegacy !== undefined ? { includeLegacy } : {}),
		invalid: false,
	};
}

function toPublicFilter(parsed: ParsedProposalFilter | undefined): MemoryProposalListFilter | undefined {
	if (!parsed || parsed.invalid) return undefined;
	return {
		...(parsed.hasSessionFilter ? { sessionId: parsed.sessionId } : {}),
		...(parsed.hasProjectFilter ? { projectCwd: parsed.projectCwd } : {}),
		...(parsed.includeLegacy !== undefined ? { includeLegacy: parsed.includeLegacy } : {}),
	};
}

export async function filterPendingProposals(
	pending: readonly PendingProposalRecord[],
	parsed: ParsedProposalFilter | undefined,
): Promise<PendingProposalRecord[]> {
	if (!parsed) return [...pending];
	if (parsed.invalid) return [];
	if (parsed.hasSessionFilter && !parsed.sessionId) return [];
	if (parsed.hasProjectFilter && !parsed.projectCwd) return [];

	const kept: PendingProposalRecord[] = [];
	for (const proposal of pending) {
		if (parsed.hasSessionFilter) {
			if (proposal.legacyUnscoped) continue;
			const sourceSessionId = normalizeSessionId(proposal.sourceSessionId);
			if (!sourceSessionId || sourceSessionId !== parsed.sessionId) continue;
			if (parsed.hasProjectFilter) {
				const sourceProjectCwd = normalizeAbsoluteCwd(proposal.sourceProjectCwd);
				if (!sourceProjectCwd || !(await areSameProjectPaths(sourceProjectCwd, parsed.projectCwd))) continue;
			}
			kept.push(proposal);
			continue;
		}
		if (parsed.hasProjectFilter) {
			if (proposal.legacyUnscoped) continue;
			const sourceProjectCwd = normalizeAbsoluteCwd(proposal.sourceProjectCwd);
			if (!sourceProjectCwd || !(await areSameProjectPaths(sourceProjectCwd, parsed.projectCwd))) continue;
			kept.push(proposal);
			continue;
		}
		if (parsed.includeLegacy === false && proposal.legacyUnscoped) continue;
		kept.push(proposal);
	}
	return kept;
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

function toMemoryProposal(p: PendingProposalRecord, sessionTitles: Map<string, string>): MemoryProposal {
	const legacyUnscoped = Boolean(p.legacyUnscoped);
	const summary = p.suggestedContent ?? "";
	const sourceSessionId = legacyUnscoped
		? undefined
		: (normalizeSessionId(p.sourceSessionId) ?? normalizeSessionId(p.sessionId));
	const sessionTitle = sourceSessionId ? sessionTitles.get(sourceSessionId) : undefined;
	const sourceProjectCwd = legacyUnscoped
		? normalizeAbsoluteCwd(p.sourceProjectCwd)
		: (normalizeAbsoluteCwd(p.sourceProjectCwd) ?? normalizeAbsoluteCwd(p.cwd));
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
		...(legacyUnscoped ? { legacyUnscoped: true } : {}),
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
}

export async function listMemoryProposals(
	ctx: NshHostContext,
	rawFilter?: unknown,
): Promise<MemoryProposal[]> {
	const parsed = parseProposalListFilter(rawFilter);
	if (parsed?.invalid) return [];
	if (parsed?.hasSessionFilter && !parsed.sessionId) return [];
	if (parsed?.hasProjectFilter && !parsed.projectCwd) return [];
	const feedback = ctx.backend.decisionFeedback;
	if (!feedback?.listPendingMemoryProposals) return [];
	const publicFilter = toPublicFilter(parsed);
	const pending = publicFilter
		? feedback.listPendingMemoryProposals(publicFilter)
		: feedback.listPendingMemoryProposals();
	const filtered = await filterPendingProposals(pending, parsed);
	if (filtered.length === 0) return [];
	const sessionTitles = await readSessionTitleMap(ctx);
	return filtered.map((p) => toMemoryProposal(p, sessionTitles));
}

export function assertExpectedProposalSession(
	expectedRaw: unknown,
	proposal: Pick<PendingProposalRecord, "traceId" | "sourceSessionId" | "legacyUnscoped">,
): string | undefined {
	if (expectedRaw === undefined) return undefined;
	const expectedSessionId = normalizeSessionId(expectedRaw);
	if (!expectedSessionId) {
		throw new NshHostError("SOURCE_SESSION_MISMATCH", "Invalid expectedSessionId for memory proposal");
	}
	const actualSessionId = proposal.legacyUnscoped ? undefined : normalizeSessionId(proposal.sourceSessionId);
	if (!actualSessionId || actualSessionId !== expectedSessionId) {
		throw new NshHostError(
			"SOURCE_SESSION_MISMATCH",
			`Proposal ${proposal.traceId} belongs to session ${actualSessionId ?? "unscoped"} and cannot be resolved from ${expectedSessionId}`,
		);
	}
	return expectedSessionId;
}

export function parseRecentAcceptedFilter(rawFilter: unknown): RecentAcceptedMemoryFilter {
	if (!rawFilter || typeof rawFilter !== "object" || Array.isArray(rawFilter)) {
		return { scope: "session", limit: DEFAULT_RECENT_LIMIT };
	}
	const obj = rawFilter as Record<string, unknown>;
	if (obj.scope !== undefined && obj.scope !== "session" && obj.scope !== "project") {
		return { scope: "session", limit: 0 };
	}
	const scope = obj.scope === "project" ? "project" : "session";
	const sessionId = normalizeSessionId(obj.sessionId);
	const projectCwd = normalizeAbsoluteCwd(obj.projectCwd);
	const rawLimit =
		typeof obj.limit === "number" && Number.isFinite(obj.limit) ? Math.floor(obj.limit) : undefined;
	const limit =
		rawLimit === undefined ? DEFAULT_RECENT_LIMIT : Math.min(Math.max(rawLimit, 0), MAX_RECENT_LIMIT);
	return { scope, ...(sessionId ? { sessionId } : {}), ...(projectCwd ? { projectCwd } : {}), limit };
}

export async function recordAcceptedProposalReceipt(
	ctx: NshHostContext,
	input: {
		readonly sessionId?: string;
		readonly projectCwd?: string;
		readonly title: string;
		readonly layer: "project" | "global";
		readonly file: string;
		readonly revisionId?: number | string;
		readonly proposalTraceId: string;
	},
): Promise<void> {
	if (!ctx.agentDir?.trim()) return;
	await appendProposalReceipt(memoryReceiptsPath(ctx.agentDir), input);
}

export async function listRecentAcceptedMemories(
	ctx: NshHostContext,
	rawFilter?: unknown,
): Promise<RecentAcceptedMemory[]> {
	const filter = parseRecentAcceptedFilter(rawFilter);
	const limit = filter.limit ?? DEFAULT_RECENT_LIMIT;
	if (limit <= 0) return [];
	if (filter.scope === "project") {
		if (!filter.projectCwd) return [];
	} else if (!filter.sessionId) {
		return [];
	}
	if (!ctx.agentDir?.trim()) return [];
	const receipts = await readMemoryReceipts(memoryReceiptsPath(ctx.agentDir));
	const indexed = receipts
		.map((entry, idx) => ({
			entry,
			idx,
			acceptedAt: Number.isFinite(Date.parse(entry.at)) ? Date.parse(entry.at) : 0,
		}))
		.filter(({ entry }) => !NON_ACCEPTED_ACTIONS.has(entry.action.toLowerCase()))
		.sort((a, b) => b.acceptedAt - a.acceptedAt || b.idx - a.idx);

	const seen = new Set<string>();
	const result: RecentAcceptedMemory[] = [];
	for (const { entry, acceptedAt } of indexed) {
		if (filter.scope === "project") {
			if (!entry.projectCwd || !filter.projectCwd) continue;
			if (!(await areSameProjectPaths(entry.projectCwd, filter.projectCwd))) continue;
		} else if (!entry.sessionId || entry.sessionId !== filter.sessionId) {
			continue;
		}
		const dedupKey = entry.proposalTraceId
			? `proposal:${entry.proposalTraceId}`
			: `${entry.layer}:${entry.projectCwd ?? ""}:${entry.file}`;
		if (seen.has(dedupKey)) continue;
		seen.add(dedupKey);
		result.push({
			id: entry.proposalTraceId
				? `proposal:${entry.proposalTraceId}`
				: `${entry.layer}:${entry.file}:${entry.revisionId ?? entry.at}`,
			title: entry.title ?? entry.file,
			layer: entry.layer,
			...(entry.file ? { file: entry.file } : {}),
			...(entry.projectCwd ? { projectCwd: entry.projectCwd } : {}),
			...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
			source: entry.source ?? "memory_save",
			acceptedAt,
			...(entry.revisionId !== undefined ? { revisionId: String(entry.revisionId) } : {}),
		});
		if (result.length >= limit) break;
	}
	return result;
}

export interface CompletedProposalResolution<T> {
	readonly result: T | null;
	readonly ownerSessionId?: string;
}

/** In-process per-proposal idempotency lock with owner-session check on replay and concurrent joins. */
export class ProposalResolutionIdempotency<T = unknown> {
	private readonly inFlight = new Map<string, Promise<CompletedProposalResolution<T>>>();
	private readonly completed = new Map<string, CompletedProposalResolution<T>>();

	private rememberCompleted(key: string, entry: CompletedProposalResolution<T>): void {
		if (this.completed.size >= MAX_IDEMPOTENCY_ENTRIES && !this.completed.has(key)) {
			const oldest = this.completed.keys().next().value;
			if (oldest !== undefined) this.completed.delete(oldest);
		}
		this.completed.set(key, entry);
	}

	private assertReplaySession(
		proposalId: string,
		expectedSessionId: string | undefined,
		ownerSessionId: string | undefined,
	): void {
		if (expectedSessionId === undefined) return;
		if (!ownerSessionId || ownerSessionId !== expectedSessionId) {
			throw new NshHostError(
				"SOURCE_SESSION_MISMATCH",
				`Proposal ${proposalId} belongs to session ${ownerSessionId ?? "unscoped"} and cannot be resolved from ${expectedSessionId}`,
			);
		}
	}

	run(
		proposalId: string,
		_idempotencyKey: string | undefined,
		execute: () => Promise<CompletedProposalResolution<T>>,
		expectedSessionId?: string,
	): Promise<T | null> {
		const key = `proposal:${proposalId}`;
		const pending = this.inFlight.get(key);
		if (pending) {
			return pending.then((entry) => {
				this.assertReplaySession(proposalId, expectedSessionId, entry.ownerSessionId);
				return entry.result;
			});
		}
		const done = this.completed.get(key);
		if (done) {
			this.assertReplaySession(proposalId, expectedSessionId, done.ownerSessionId);
			return Promise.resolve(done.result);
		}
		const task = execute()
			.then((entry) => {
				this.rememberCompleted(key, entry);
				return entry;
			})
			.finally(() => {
				if (this.inFlight.get(key) === task) this.inFlight.delete(key);
			});
		this.inFlight.set(key, task);
		return task.then((entry) => entry.result);
	}
}
