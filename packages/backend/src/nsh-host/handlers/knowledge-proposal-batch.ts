import { basename } from "node:path";
import type {
	KnowledgeActivityEvent,
	KnowledgeBatchResolveItem,
	KnowledgeBatchResolveResult,
	KnowledgeProposalHistoryItem,
	KnowledgeProposalTier,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { KnowledgeReader } from "../../extensions/knowledge-reader";
import {
	type KnowledgeProposalResolution,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";

export type KnowledgeProposalTierMeta = {
	tier: KnowledgeProposalTier;
	batchId?: string;
	autoApplied?: boolean;
};
export type UndoKnowledgeProposalResult = {
	readonly undone: true;
	readonly id: string;
	readonly status: "reverted";
	readonly relPath: string;
	readonly tier: KnowledgeProposalTier;
};
export interface KnowledgeProposalBatchDeps {
	assertId: (raw: unknown) => string;
	resolveCwd: (ctx: NshHostContext, raw: unknown) => Promise<string | undefined>;
	allowedRoots: (ctx: NshHostContext) => Promise<string[]>;
	normalizePosixTargetPath: (raw: unknown) => string;
	resolveProposal: (
		ctx: NshHostContext,
		rawId: unknown,
		rawDecision: unknown,
		rawOpts: unknown,
	) => Promise<KnowledgeProposalResolution>;
	rethrowConflict: (error: unknown) => never;
}

const MAX_BATCH_SIZE = 50;
const UNDO_CONFLICT_RE = /refresh wiki history|conflict|changed|overwritten|mismatch/i;

function isSafeVaultRelPath(raw: unknown): boolean {
	if (typeof raw !== "string") return false;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) return false;
	const slashed = trimmed.replaceAll("\\", "/");
	if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return false;
	const segs = slashed.split("/").filter(Boolean);
	return segs.length > 0 && !segs.some((seg) => seg === "." || seg === "..");
}

type Rec = Record<string, unknown>;
export const asRec = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
export const asStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
export const normalizeProposalTier = (raw: unknown): KnowledgeProposalTier =>
	raw === "K1" || raw === "K2" || raw === "K3" ? raw : "K3";

export const parseIsoTimestamp = (raw: unknown, fallbackMs = 0): string => {
	const ms = typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" ? raw : fallbackMs;
	return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
};

export function extractProposalTierMeta(primary: Rec, fallback?: Rec | null): KnowledgeProposalTierMeta {
	const batchId = asStr(primary.batchId) || asStr(fallback?.batchId) || undefined;
	const autoApplied =
		typeof primary.autoApplied === "boolean"
			? primary.autoApplied
			: typeof fallback?.autoApplied === "boolean"
				? fallback.autoApplied
				: undefined;
	return {
		tier: normalizeProposalTier(primary.tier ?? fallback?.tier),
		...(batchId ? { batchId } : {}),
		...(typeof autoApplied === "boolean" ? { autoApplied } : {}),
	};
}

export async function fetchBindingRevision(service: KnowledgeReader, cwd: string): Promise<number | null> {
	const b = asRec(await service.query("binding", {}, cwd).catch(() => null));
	const ov =
		typeof b?.revision === "number"
			? b
			: asRec(asRec(await service.query("overview", {}, cwd).catch(() => null))?.binding);
	return typeof ov?.revision === "number" ? ov.revision : b && asStr(b.vault) ? 1 : null;
}

const emitKnowledgeActivity = (ctx: NshHostContext, event: KnowledgeActivityEvent) => ctx.emitEvent(event);

function assertHashString(raw: unknown, field: string): string {
	if (typeof raw !== "string" || !raw.trim() || /[\s\0]/.test(raw))
		throw new NshHostError("INVALID_ARGS", `Invalid ${field}`);
	return raw.trim();
}

function parseHistoryArgs(rawFirst: unknown, rawSecond: unknown): { rawCwd: unknown; limit: number } {
	const rec = asRec(rawFirst);
	if (!rec && rawFirst != null && typeof rawFirst !== "string")
		throw new NshHostError("INVALID_ARGS", "Invalid listProposalHistory parameters");
	const [rawCwd, rawLimit] = rec ? [rec.projectCwd, rec.limit] : [rawFirst, rawSecond];
	if (rawLimit == null) return { rawCwd, limit: 30 };
	if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit))
		throw new NshHostError("INVALID_ARGS", "limit must be a finite number");
	return { rawCwd, limit: Math.min(100, Math.max(1, Math.trunc(rawLimit))) };
}

async function fetchHistoryItems(service: KnowledgeReader, cwd: string) {
	const revision = await fetchBindingRevision(service, cwd);
	if (revision === null) return null;
	const res = await service.query("reviewHistory", { revision }, cwd).catch(() => null);
	const rawList = Array.isArray(res) ? res : ((asRec(res)?.items as unknown[]) ?? []);
	return { revision, items: rawList.map(asRec).filter((r): r is Rec => r !== null) };
}

async function checkNoteLiveHash(service: KnowledgeReader, cwd: string, revision: number, relPath: string) {
	if (!relPath) return { exists: false, hash: "" };
	const note = asRec(await service.query("readNote", { revision, path: relPath }, cwd).catch(() => null));
	return note ? { exists: note.missing !== true, hash: asStr(note.hash) } : { exists: false, hash: "" };
}

async function toHistoryItem(
	service: KnowledgeReader,
	deps: KnowledgeProposalBatchDeps,
	row: { cwd: string; revision: number; item: Rec; reviewedAt: string },
): Promise<KnowledgeProposalHistoryItem> {
	const { cwd, revision, item, reviewedAt } = row;
	const [id, afterHash, batchId] = [asStr(item.id), asStr(item.afterHash), asStr(item.batchId) || undefined];
	const rawRelPath = item.relPath ?? item.path ?? item.targetPath;
	const safeRelPath = isSafeVaultRelPath(rawRelPath);
	const relPath = safeRelPath ? deps.normalizePosixTargetPath(rawRelPath) : "";
	const title = asStr(item.title) || basename(relPath, ".md") || id;
	const status = item.status === "rejected" || item.status === "reverted" ? item.status : "applied";
	let reversible =
		status === "applied" && Boolean(afterHash) && item.reversible !== false && Boolean(relPath);
	if (reversible) {
		const live = await checkNoteLiveHash(service, cwd, revision, relPath);
		reversible = live.exists && Boolean(live.hash) && live.hash === afterHash;
	}
	return {
		id,
		relPath,
		title,
		tier: normalizeProposalTier(item.tier),
		status,
		autoApplied: typeof item.autoApplied === "boolean" ? item.autoApplied : item.reviewMethod === "automatic",
		reviewedAt,
		afterHash,
		beforeHash: asStr(item.beforeHash) || null,
		summary: asStr(item.summary) || asStr(item.rationale) || title,
		reversible,
		...(batchId ? { batchId } : {}),
		sourceProjectCwd: cwd,
	};
}

async function listProposalHistory(
	ctx: NshHostContext,
	deps: KnowledgeProposalBatchDeps,
	rawFirst: unknown,
	rawSecond: unknown,
): Promise<KnowledgeProposalHistoryItem[]> {
	const { rawCwd, limit } = parseHistoryArgs(rawFirst, rawSecond);
	const [cwdArg, service] = [await deps.resolveCwd(ctx, rawCwd), ctx.backend.knowledgeRead];
	if (!service) return [];
	const seen = new Set<string>();
	const rows: Array<{ cwd: string; revision: number; item: Rec; reviewedAt: string }> = [];
	for (const cwd of cwdArg ? [cwdArg] : await deps.allowedRoots(ctx)) {
		const fetched = await fetchHistoryItems(service, cwd);
		for (const item of fetched?.items ?? []) {
			const id = asStr(item.id);
			if (!id || seen.has(id) || !fetched) continue;
			seen.add(id);
			rows.push({ cwd, revision: fetched.revision, item, reviewedAt: parseIsoTimestamp(item.reviewedAt) });
		}
	}
	rows.sort((a, b) => Date.parse(b.reviewedAt) - Date.parse(a.reviewedAt));
	return Promise.all(rows.slice(0, limit).map((row) => toHistoryItem(service, deps, row)));
}

async function locateHistoryItem(
	ctx: NshHostContext,
	deps: KnowledgeProposalBatchDeps,
	service: KnowledgeReader,
	id: string,
	cwdArg?: string,
) {
	for (const cwd of cwdArg ? [cwdArg] : await deps.allowedRoots(ctx)) {
		const fetched = await fetchHistoryItems(service, cwd);
		const item = fetched?.items.find((entry) => asStr(entry.id) === id);
		if (fetched && item) return { cwd, revision: fetched.revision, item };
	}
	throw new NshHostError("NOT_FOUND", `Wiki proposal history not found: ${id}`);
}

async function undoProposal(
	ctx: NshHostContext,
	deps: KnowledgeProposalBatchDeps,
	rawFirst: unknown,
	rawSecond: unknown,
	rawThird: unknown,
): Promise<UndoKnowledgeProposalResult> {
	const rec = asRec(rawFirst);
	const [rawId, rawHash, rawCwd] = rec
		? [rec.id, rec.expectedHash, rec.projectCwd]
		: [rawFirst, rawSecond, rawThird];
	const expectedHash = rawHash == null ? undefined : assertHashString(rawHash, "expectedHash");
	const [id, cwdArg, service] = [
		deps.assertId(rawId),
		await deps.resolveCwd(ctx, rawCwd),
		ctx.backend.knowledgeRead,
	];
	if (!service) throw new NshHostError("SERVICE_UNAVAILABLE", "Knowledge service unavailable");
	const loc = await locateHistoryItem(ctx, deps, service, id, cwdArg);
	const [status, afterHash] = [asStr(loc.item.status) || "applied", asStr(loc.item.afterHash)];
	if (status !== "applied")
		throw new NshHostError("CONFLICT", `Wiki proposal cannot be undone (status: ${status})`);
	if (expectedHash && afterHash && expectedHash !== afterHash)
		throw new NshHostError("CONFLICT", "Wiki proposal hash mismatch; refresh history before undo");
	const effectiveHash = expectedHash ?? afterHash;
	if (!effectiveHash)
		throw new NshHostError("INVALID_ARGS", "expectedHash is required when proposal history lacks afterHash");
	const rawRelPath = loc.item.relPath ?? loc.item.path ?? loc.item.targetPath;
	if (!isSafeVaultRelPath(rawRelPath))
		throw new NshHostError("CONFLICT", "Target note path is unsafe; refusing undo");
	const relPath = deps.normalizePosixTargetPath(rawRelPath);
	const [live, tier] = [
		await checkNoteLiveHash(service, loc.cwd, loc.revision, relPath),
		normalizeProposalTier(loc.item.tier),
	];
	if (!live.exists || !live.hash || live.hash !== effectiveHash)
		throw new NshHostError("CONFLICT", "Target note changed, missing, or unreadable; refusing blind undo");
	try {
		const res = asRec(
			await service.act("reviewUndo", { revision: loc.revision, id, expectedHash: effectiveHash }, loc.cwd),
		);
		const rawFinal = res?.path ?? relPath;
		const finalPath = isSafeVaultRelPath(rawFinal) ? deps.normalizePosixTargetPath(rawFinal) : relPath;
		emitKnowledgeActivity(ctx, {
			type: "knowledge_activity",
			action: "reverted",
			id,
			relPath: finalPath,
			tier,
			projectCwd: loc.cwd,
		});
		return { undone: true, id, status: "reverted", relPath: finalPath, tier };
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if ((error as { code?: unknown } | null)?.code === "CONFLICT" || UNDO_CONFLICT_RE.test(msg))
			throw new NshHostError("CONFLICT", msg);
		deps.rethrowConflict(error);
	}
}

function validateBatchItems(
	deps: KnowledgeProposalBatchDeps,
	rawParams: unknown,
): KnowledgeBatchResolveItem[] {
	const rawItems = Array.isArray(rawParams) ? rawParams : asRec(rawParams)?.items;
	if (!Array.isArray(rawItems))
		throw new NshHostError("INVALID_ARGS", "resolveProposalBatch requires an items array");
	if (rawItems.length > MAX_BATCH_SIZE)
		throw new NshHostError("INVALID_ARGS", `Batch size exceeds maximum limit of ${MAX_BATCH_SIZE}`);
	return rawItems.map((entry) => {
		const item = asRec(entry);
		if (!item) throw new NshHostError("INVALID_ARGS", "Each batch item must be an object");
		if (item.decision !== "approve" && item.decision !== "reject")
			throw new NshHostError("INVALID_ARGS", "Batch item decision must be 'approve' or 'reject'");
		if (item.projectCwd != null && typeof item.projectCwd !== "string")
			throw new NshHostError("INVALID_ARGS", "Batch item projectCwd must be a string");
		return {
			id: deps.assertId(item.id),
			proposalHash: assertHashString(item.proposalHash, "proposalHash"),
			decision: item.decision,
			...(typeof item.projectCwd === "string" ? { projectCwd: item.projectCwd } : {}),
		};
	});
}

async function resolveProposalBatch(
	ctx: NshHostContext,
	deps: KnowledgeProposalBatchDeps,
	rawParams: unknown,
): Promise<KnowledgeBatchResolveResult> {
	const items = validateBatchItems(deps, rawParams);
	const results: KnowledgeBatchResolveResult["results"] = [];
	const succeededIds: string[] = [];
	for (const item of items) {
		try {
			const resolved = await deps.resolveProposal(
				ctx,
				item.id,
				item.decision === "approve" ? "accept" : "reject",
				{ proposalHash: item.proposalHash, ...(item.projectCwd ? { projectCwd: item.projectCwd } : {}) },
			);
			succeededIds.push(item.id);
			results.push({
				id: item.id,
				ok: true,
				status: resolved.status,
				...(resolved.targetPath ? { targetPath: resolved.targetPath } : {}),
			});
		} catch (error) {
			results.push({
				id: item.id,
				ok: false,
				code: error instanceof NshHostError ? error.code : "INTERNAL_ERROR",
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (succeededIds.length > 0)
		emitKnowledgeActivity(ctx, {
			type: "knowledge_activity",
			action: "batch_resolved",
			count: succeededIds.length,
			succeededIds,
		});
	return { results };
}

export const createKnowledgeProposalBatchHandlers = (
	ctx: NshHostContext,
	deps: KnowledgeProposalBatchDeps,
): Record<string, RpcHandler> => ({
	"knowledge.listProposalHistory": (a, b) => listProposalHistory(ctx, deps, a, b),
	"knowledge.undoProposal": (a, b, c) => undoProposal(ctx, deps, a, b, c),
	"knowledge.resolveProposalBatch": (p) => resolveProposalBatch(ctx, deps, p),
});
