import { realpath as fsRealpath } from "node:fs";
import { realpath as fsRealpathNative } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import type { MemoryProposalBasis, MemoryProposalType } from "../types";

const realpathAsync: (path: string) => Promise<string> = promisify(fsRealpath);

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
	let normalized = platform === "win32" ? raw.trim().replaceAll("/", "\\") : resolve(raw);
	if (platform === "win32") {
		if (/^[A-Za-z]:\\/.test(normalized)) {
			normalized = normalized.replace(/\\+$/, "");
			if (/^[A-Za-z]:$/.test(normalized)) normalized = `${normalized}\\`;
		}
	} else if (normalized.length > 1) {
		normalized = normalized.replace(/\/+$/, "");
	}
	return platform === "darwin" || platform === "win32"
		? normalized.normalize("NFC").toLowerCase()
		: normalized;
}

/**
 * Cross-platform path equality for `SOURCE_PROJECT_MISMATCH`:
 * normalizes trailing slashes, Unicode NFC, macOS/Windows case-insensitivity, symlinks via
 * `util.promisify(fs.realpath)` (matching `project-roster.ts`), and Windows 8.3 short paths via native realpath.
 */
export async function areSameProjectPaths(
	a: string,
	b: string,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	if (foldProjectPathForCompare(a, platform) === foldProjectPathForCompare(b, platform)) return true;
	const [realA, realB] = await Promise.all([
		realpathAsync(a).catch(() => a),
		realpathAsync(b).catch(() => b),
	]);
	if (foldProjectPathForCompare(realA, platform) === foldProjectPathForCompare(realB, platform)) return true;
	const [nativeA, nativeB] = await Promise.all([
		fsRealpathNative(a).catch(() => realA),
		fsRealpathNative(b).catch(() => realB),
	]);
	return foldProjectPathForCompare(nativeA, platform) === foldProjectPathForCompare(nativeB, platform);
}

export function normalizeUserQuote(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed.slice(0, 500) : undefined;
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
