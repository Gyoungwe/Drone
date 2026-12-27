import { basename, isAbsolute } from "node:path";
import type { SessionEvent } from "@drone/shared";
import type { KnowledgeActivityEvent, KnowledgeProposalTier } from "@gyoungwe/drone-contracts/nsh-protocol";

type Rec = Record<string, unknown>;

const MAX_SEEN_KEYS = 256;
const WIKI_TOOL_NAMES = new Set(["knowledge_wiki", "research_propose_wiki_update"]);

const asRec = (v: unknown): Rec | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null;

const asStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function normalizeSafeVaultRelPath(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) return null;
	const slashed = trimmed.replaceAll("\\", "/");
	if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return null;
	const segs = slashed.split("/").filter(Boolean);
	if (segs.length === 0 || segs.some((seg) => seg === "." || seg === "..")) return null;
	return segs.join("/");
}

function normalizeTier(raw: unknown): KnowledgeProposalTier | undefined {
	return raw === "K1" || raw === "K2" || raw === "K3" ? raw : undefined;
}

function normalizeProjectCwd(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) return undefined;
	return trimmed;
}

function extractProposalPayload(toolName: string, details: Rec, cachedToolArgs: unknown): Rec | null {
	if (WIKI_TOOL_NAMES.has(toolName)) {
		const args = asRec(cachedToolArgs);
		if (args?.action === "review_status") return null;
		return details;
	}
	if (toolName === "knowledge_delegate") {
		return asRec(details.proposal);
	}
	return null;
}

function resolveActivityAction(
	payload: Rec,
	tier: KnowledgeProposalTier | undefined,
): "k1_created" | "k2_appended" | "k3_staged" | null {
	const status = asStr(payload.status);
	if (status === "applied") {
		const autoApplied =
			typeof payload.autoApplied === "boolean"
				? payload.autoApplied
				: payload.reviewMethod === "automatic" || payload.vaultWritten === true;
		if (!autoApplied) return null;
		if (tier === "K1") return "k1_created";
		if (tier === "K2") return "k2_appended";
		return null;
	}
	if (status === "pending") return "k3_staged";
	return null;
}

/**
 * Extracts K1 auto-create, K2 auto-append, and K3 staged `knowledge_activity` events
 * from Pi `tool_execution_end` results with bounded deduplication.
 */
export class KnowledgeActivityBridge {
	private readonly seen = new Set<string>();

	observe(
		event: SessionEvent,
		cachedToolArgs: unknown,
		cwd: string | undefined,
	): KnowledgeActivityEvent | null {
		if (event.type !== "tool_execution_end" || event.isError) return null;
		const details = asRec((event.result as { details?: unknown } | null | undefined)?.details);
		if (!details) return null;
		const payload = extractProposalPayload(event.toolName, details, cachedToolArgs);
		if (!payload) return null;
		const id = asStr(payload.id);
		const relPath = normalizeSafeVaultRelPath(payload.path ?? payload.relPath ?? payload.targetPath);
		if (!id || !relPath) return null;
		const tier = normalizeTier(payload.tier);
		const action = resolveActivityAction(payload, tier);
		if (!action) return null;
		const afterHash = asStr(payload.afterHash) || undefined;
		const projectCwd = normalizeProjectCwd(cwd);
		const dedupeKey = `${action}:${id}:${afterHash ?? ""}:${projectCwd ?? ""}`;
		if (this.seen.has(dedupeKey)) return null;
		this.seen.add(dedupeKey);
		if (this.seen.size > MAX_SEEN_KEYS) {
			const oldest = this.seen.values().next().value;
			if (oldest !== undefined) this.seen.delete(oldest);
		}
		const title = asStr(payload.title) || basename(relPath, ".md") || id;
		const summary = asStr(payload.summary) || asStr(payload.rationale) || undefined;
		return {
			type: "knowledge_activity",
			action,
			id,
			relPath,
			title,
			tier: tier ?? (action === "k3_staged" ? "K3" : action === "k1_created" ? "K1" : "K2"),
			...(afterHash ? { afterHash } : {}),
			...(summary ? { summary } : {}),
			...(projectCwd ? { projectCwd } : {}),
		};
	}
}
