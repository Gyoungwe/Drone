import { MEMORY_ERROR_CODES, type MemoryEntryRef } from "@drone/shared";
import { normalizeHostAlias } from "../../extensions/ask-user-memory-proposal";
import type { PiCoreGroomSuggestion, PiCoreLocation } from "../../extensions/pi-core-library";
import { resolveGlobalMemoryDir } from "../../services/memory-global-dir";
import {
	type MemoryGroomApplyInput,
	type MemoryGroomApplyResult,
	type MemoryGroomPreviewInput,
	type MemoryGroomPreviewResult,
	type MemoryGroomSuggestion,
	type NshHostContext,
	NshHostError,
} from "../types";
import { normalizeProposalType } from "./memory-proposal-resolve";

const UNSUPPORTED_REASON =
	"Bundled pi-core does not yet support /memory-groom preview (requires @gyoungwe/pi-core >= 1.5.0).";

const KNOWN_GROOM_ERROR_CODES = new Set([
	"BASELINE_HASH_MISMATCH",
	"USER_PROTECTED",
	"GROOM_INVALID",
	"GROOM_UNSUPPORTED",
]);

export interface MemoryGroomDeps {
	readonly encodeRefId: (ref: MemoryEntryRef) => string;
	readonly resolveMemoryCwd: (ctx: NshHostContext, rawPath: string) => Promise<string>;
}

function mapGroomSuggestion(
	suggestion: PiCoreGroomSuggestion,
	location: PiCoreLocation,
	encodeRefId: (ref: MemoryEntryRef) => string,
): MemoryGroomSuggestion {
	const type = normalizeProposalType(suggestion.type);
	const host = type === "reference" ? normalizeHostAlias(suggestion.host) : undefined;
	const diff = suggestion.diff.map((item) => ({
		file: item.file,
		before: item.before,
		after: item.after,
	}));
	const before =
		suggestion.before ??
		diff
			.map((item) => item.before)
			.filter(Boolean)
			.join("\n\n");
	const after =
		suggestion.after ??
		diff
			.map((item) => item.after ?? "")
			.filter(Boolean)
			.join("\n\n");
	return {
		id: suggestion.id,
		scope: location.layer,
		...(location.layer === "project" && location.projectPath ? { projectCwd: location.projectPath } : {}),
		action: suggestion.action,
		title: suggestion.title,
		reason: suggestion.reason,
		...(type ? { type } : {}),
		...(host ? { host } : {}),
		affectedFiles: [...suggestion.affectedFiles],
		affectedIds: suggestion.affectedFiles.map((file) =>
			encodeRefId({ kind: "file", layer: location.layer, file }),
		),
		before,
		after,
		diff,
		baselineHash: suggestion.baselineHash,
		userProtected: suggestion.userProtected === true,
	};
}

function normalizeLimit(raw: unknown): number | undefined {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
	const rounded = Math.floor(raw);
	return rounded >= 1 ? Math.min(rounded, 100) : undefined;
}

function parseOptionalGroomScope(raw: unknown): "project" | "global" | undefined {
	if (raw === undefined) return undefined;
	if (raw === "project" || raw === "global") return raw;
	throw new NshHostError("INVALID_ARGS", `Invalid memory groom scope: ${String(raw)}`);
}

export async function previewMemoryGroom(
	ctx: NshHostContext,
	deps: MemoryGroomDeps,
	rawInput?: unknown,
): Promise<MemoryGroomPreviewResult> {
	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	if (typeof mem.groomPreview !== "function") {
		return { supported: false, unsupportedReason: UNSUPPORTED_REASON, suggestions: [] };
	}

	const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as MemoryGroomPreviewInput;
	const scope = parseOptionalGroomScope(input.scope);
	const limit = normalizeLimit(input.limit);
	const hasExplicitProjectCwd = input.projectCwd !== undefined;
	const locations: PiCoreLocation[] = [];

	if (scope !== "global") {
		if (hasExplicitProjectCwd) {
			const cwd = await deps.resolveMemoryCwd(ctx, String(input.projectCwd));
			locations.push({ layer: "project", projectPath: cwd });
		} else if (scope === "project") {
			const cwd = await deps.resolveMemoryCwd(ctx, ctx.defaultCwd);
			locations.push({ layer: "project", projectPath: cwd });
		} else {
			const cwd = await deps.resolveMemoryCwd(ctx, ctx.defaultCwd).catch(() => null);
			if (cwd) locations.push({ layer: "project", projectPath: cwd });
		}
	}
	if (scope !== "project") {
		locations.push({ layer: "global", globalDir: resolveGlobalMemoryDir({ agentDir: ctx.agentDir }) });
	}

	const suggestions: MemoryGroomSuggestion[] = [];
	for (const location of locations) {
		let preview: Awaited<ReturnType<NonNullable<typeof mem.groomPreview>>>;
		try {
			preview = await mem.groomPreview(location, limit ? { limit } : undefined);
		} catch (error) {
			const isUnavailableAutoProbe =
				scope === undefined &&
				!hasExplicitProjectCwd &&
				location.layer === "project" &&
				error instanceof Error &&
				error.message === MEMORY_ERROR_CODES.projectLayerUnavailable;
			if (isUnavailableAutoProbe) continue;
			throw error;
		}
		if (preview === null) {
			return { supported: false, unsupportedReason: UNSUPPORTED_REASON, suggestions: [] };
		}
		for (const item of preview.suggestions) {
			suggestions.push(mapGroomSuggestion(item, location, deps.encodeRefId));
		}
	}

	return {
		supported: true,
		suggestions: limit ? suggestions.slice(0, limit) : suggestions,
	};
}

export async function applyMemoryGroom(
	ctx: NshHostContext,
	deps: MemoryGroomDeps,
	rawInput: unknown,
): Promise<MemoryGroomApplyResult> {
	const mem = ctx.backend.memory;
	if (!mem) throw new NshHostError("SERVICE_UNAVAILABLE", "Memory unavailable");
	if (typeof mem.groomApply !== "function") {
		throw new NshHostError("GROOM_UNSUPPORTED", UNSUPPORTED_REASON);
	}
	const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Partial<MemoryGroomApplyInput>;
	const proposalId = typeof input.proposalId === "string" ? input.proposalId.trim() : "";
	const baselineHash = typeof input.baselineHash === "string" ? input.baselineHash.trim() : "";
	if (!proposalId || !baselineHash) {
		throw new NshHostError("INVALID_ARGS", "proposalId and baselineHash are required");
	}
	const scope = parseOptionalGroomScope(input.scope) ?? "project";
	const location: PiCoreLocation =
		scope === "global"
			? { layer: "global", globalDir: resolveGlobalMemoryDir({ agentDir: ctx.agentDir }) }
			: {
					layer: "project",
					projectPath: await deps.resolveMemoryCwd(ctx, input.projectCwd ?? ctx.defaultCwd),
				};

	try {
		const result = await mem.groomApply(location, { id: proposalId, baselineHash });
		return {
			applied: true,
			proposalId: result.id,
			action: result.action,
			affectedIds: result.affectedFiles.map((file) =>
				deps.encodeRefId({ kind: "file", layer: location.layer, file }),
			),
			revisionIds: [...result.revisionIds],
		};
	} catch (error) {
		if (error instanceof NshHostError) throw error;
		const code = (error as { code?: unknown })?.code;
		if (typeof code === "string" && KNOWN_GROOM_ERROR_CODES.has(code)) {
			throw new NshHostError(code, error instanceof Error ? error.message : `Groom failed: ${code}`);
		}
		throw error;
	}
}
