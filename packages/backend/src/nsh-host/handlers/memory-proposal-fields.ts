import { isAbsolute } from "node:path";
import { areSameProjectPaths, foldProjectPath } from "../../project/project-path";
import type { MemoryProposalBasis, MemoryProposalType } from "../types";

export { areSameProjectPaths };

const GLOBAL_SCOPE_HINT =
	/\b(global|all projects|cross-project|user preference|always use|default style)\b|跨项目|全局|通用偏好|默认规则|默认使用/i;
const VALID_PROPOSAL_TYPES = new Set<MemoryProposalType>(["user", "feedback", "project", "reference"]);

export function normalizeProposalType(value: unknown): MemoryProposalType | undefined {
	return typeof value === "string" && VALID_PROPOSAL_TYPES.has(value as MemoryProposalType)
		? (value as MemoryProposalType)
		: undefined;
}

export function normalizeProposalLayer(value: unknown): "project" | "global" | undefined {
	return value === "project" || value === "global" ? value : undefined;
}

export function normalizeProposalBasis(value: unknown): MemoryProposalBasis | undefined {
	return value === "user-stated" || value === "ask-user-confirmed" ? value : undefined;
}

export function normalizeAbsoluteCwd(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed && !trimmed.includes("\0") && isAbsolute(trimmed) ? trimmed : undefined;
}

export function foldProjectPathForCompare(raw: string, platform: NodeJS.Platform = process.platform): string {
	return foldProjectPath(raw, platform);
}

export function normalizeUserQuote(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed.slice(0, 500) : undefined;
}

export function normalizeSessionId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed || undefined;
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
