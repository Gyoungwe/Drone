import { lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { WorkspaceReadAttachmentThumbnailInput } from "@gyoungwe/drone-contracts/nsh-protocol";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { type NshHostContext, NshHostError } from "../types";
import { assertAllowedAttachmentLocation, isSelectedAttachmentPath } from "./conversation-files";
import { publicPath, readOnlyWorkspacePath, resolveReadFilePath } from "./workspace";
import {
	hasUnsafeControlChars,
	matchesCanonicalOrDarwinAlias,
	normalizeWorkspacePathInput,
	pickUniqueActiveWorkspaceRoot,
} from "./workspace-path-resolve";

export const DEFAULT_ATTACHMENT_MAX_WIDTH = 160;
export const MIN_ATTACHMENT_MAX_WIDTH = 32;
export const MAX_ATTACHMENT_MAX_WIDTH = 1600;

const ATTACHMENT_UNREADABLE_MSG = "Attachment is not available";
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const ENCODED_TRAVERSAL_RE = /(?:^|[\\/])(?:\.|%2e)(?:\.|%2e)(?:[\\/]|$)/i;
const MAX_HISTORY_FILE_BYTES = 64 * 1024 * 1024;
const ATTACHMENTS_MARKER = "[Attachments:";

export interface ParsedAttachmentThumbnailInput {
	readonly path: string;
	readonly sessionId?: string;
	readonly cwd?: string;
	readonly maxWidth: number;
}

function denyAttachment(): never {
	throw new NshHostError("ATTACHMENT_UNREADABLE", ATTACHMENT_UNREADABLE_MSG);
}

function hasPathTraversal(raw: string): boolean {
	if (PARENT_TRAVERSAL_RE.test(raw)) return true;
	return /^file:/i.test(raw) && ENCODED_TRAVERSAL_RE.test(raw);
}

export function clampAttachmentMaxWidth(rawWidth: unknown): number {
	if (typeof rawWidth !== "number" || !Number.isFinite(rawWidth)) {
		return DEFAULT_ATTACHMENT_MAX_WIDTH;
	}
	return Math.min(MAX_ATTACHMENT_MAX_WIDTH, Math.max(MIN_ATTACHMENT_MAX_WIDTH, Math.round(rawWidth)));
}

export function parseAttachmentThumbnailInput(rawInput: unknown): ParsedAttachmentThumbnailInput {
	if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
		denyAttachment();
	}
	const rec = rawInput as Partial<WorkspaceReadAttachmentThumbnailInput>;
	if (typeof rec.path !== "string" || !rec.path.trim() || hasUnsafeControlChars(rec.path)) {
		denyAttachment();
	}
	const sessionId =
		typeof rec.sessionId === "string" && rec.sessionId.trim() ? rec.sessionId.trim() : undefined;
	const cwd = typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : undefined;
	return {
		path: rec.path.trim(),
		sessionId,
		cwd,
		maxWidth: clampAttachmentMaxWidth(rec.maxWidth),
	};
}

function startsWithAttachmentPathPrefix(text: string, idx: number): boolean {
	const ch = text[idx];
	if (!ch) return false;
	if (ch === "/") return true;
	if (ch === "~" && (text[idx + 1] === "/" || text[idx + 1] === "\\")) return true;
	if (
		((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")) &&
		text[idx + 1] === ":" &&
		(text[idx + 2] === "/" || text[idx + 2] === "\\")
	) {
		return true;
	}
	return text.slice(idx, idx + 7).toLowerCase() === "file://";
}

/** Linear O(N) splitter for comma-separated attachment paths (no regex backtracking). */
function splitAttachmentList(inner: string): string[] {
	const items: string[] = [];
	let start = 0;
	let i = 0;
	while (i < inner.length) {
		if (inner[i] === ",") {
			let j = i + 1;
			while (j < inner.length && (inner[j] === " " || inner[j] === "\t")) j += 1;
			if (j > i + 1 && startsWithAttachmentPathPrefix(inner, j)) {
				const seg = inner.slice(start, i).trim();
				if (seg) items.push(seg);
				start = j;
				i = j;
				continue;
			}
			i = j;
			continue;
		}
		i += 1;
	}
	const tail = inner.slice(start).trim();
	if (tail) items.push(tail);
	return items;
}

/** Linear O(N) balanced-bracket extractor supporting filenames containing `[` / `]`. */
export function extractUserAttachmentPaths(text: string): string[] {
	const results: string[] = [];
	let pos = 0;
	while (pos < text.length) {
		const openIdx = text.indexOf(ATTACHMENTS_MARKER, pos);
		if (openIdx === -1) break;
		const contentStart = openIdx + ATTACHMENTS_MARKER.length;
		let lineEnd = text.length;
		for (let k = contentStart; k < text.length; k += 1) {
			if (text[k] === "\n" || text[k] === "\r") {
				lineEnd = k;
				break;
			}
		}
		let depth = 1;
		let closeIdx = -1;
		let lastBracket = -1;
		for (let k = contentStart; k < lineEnd; k += 1) {
			const ch = text[k];
			if (ch === "[") depth += 1;
			else if (ch === "]") {
				lastBracket = k;
				depth -= 1;
				if (depth === 0) {
					closeIdx = k;
					break;
				}
			}
		}
		if (closeIdx === -1) closeIdx = lastBracket;
		if (closeIdx === -1) {
			pos = lineEnd + 1;
			continue;
		}
		const inner = text.slice(contentStart, closeIdx).trim();
		if (inner) {
			for (const item of splitAttachmentList(inner)) {
				if (item && !hasUnsafeControlChars(item)) {
					results.push(item);
				}
			}
		}
		pos = closeIdx + 1;
	}
	return results;
}

async function isAuthorizedBySessionHistory(
	ctx: NshHostContext,
	sessionId: string,
	canonicalTarget: string,
): Promise<boolean> {
	if (!SESSION_ID_RE.test(sessionId) || sessionId.includes("..")) {
		return false;
	}
	const sessions = ctx.backend.sessions;
	if (!sessions) return false;
	const found = sessions.findSessionMeta
		? await sessions.findSessionMeta(sessionId).catch(() => undefined)
		: (await sessions.listAllSessions().catch(() => [])).find((m) => m.sessionId === sessionId);
	if (!found) return false;
	if (typeof found.sessionFile === "string" && found.sessionFile) {
		const sf = lstatSync(found.sessionFile, { throwIfNoEntry: false });
		if (sf && (sf.isSymbolicLink() || !sf.isFile() || sf.size > MAX_HISTORY_FILE_BYTES)) {
			return false;
		}
	}
	const rawMessages =
		(await sessions.peekSessionMessages?.(sessionId, found).catch(() => null)) ??
		(await sessions.getSessionMessages?.(sessionId).catch(() => null));
	if (!Array.isArray(rawMessages) || rawMessages.length === 0) return false;

	for (const msg of rawMessages) {
		if (msg?.role !== "user") continue;
		const sources: string[] = [];
		if (typeof msg.text === "string" && msg.text.includes(ATTACHMENTS_MARKER)) {
			sources.push(msg.text);
		}
		if (typeof msg.sourceText === "string" && msg.sourceText.includes(ATTACHMENTS_MARKER)) {
			sources.push(msg.sourceText);
		}
		for (const src of sources) {
			for (const rawPath of extractUserAttachmentPaths(src)) {
				if (hasPathTraversal(rawPath)) continue;
				let normalized: string;
				try {
					normalized = normalizeWorkspacePathInput(rawPath);
				} catch {
					continue;
				}
				if (!isAbsolute(normalized) || PARENT_TRAVERSAL_RE.test(normalized)) continue;
				const absNorm = resolve(normalized);
				if (!matchesCanonicalOrDarwinAlias(absNorm, canonicalTarget, foldPath)) continue;
				const info = lstatSync(normalized, { throwIfNoEntry: false });
				if (!info || info.isSymbolicLink() || !info.isFile()) continue;
				const resolved = await realpath(normalized).catch(() => "");
				if (
					resolved &&
					resolved === canonicalTarget &&
					matchesCanonicalOrDarwinAlias(absNorm, resolved, foldPath)
				) {
					return true;
				}
			}
		}
	}
	return false;
}

async function authorizeRelativeWorkspacePath(
	ctx: NshHostContext,
	normalizedRel: string,
	rawCwd: string | undefined,
): Promise<string> {
	let baseDir: string;
	if (rawCwd !== undefined) {
		if (hasUnsafeControlChars(rawCwd) || hasPathTraversal(rawCwd)) denyAttachment();
		const normCwd = normalizeWorkspacePathInput(rawCwd);
		if (!isAbsolute(normCwd) || PARENT_TRAVERSAL_RE.test(normCwd)) denyAttachment();
		const cwdInfo = lstatSync(normCwd, { throwIfNoEntry: false });
		if (!cwdInfo || cwdInfo.isSymbolicLink() || !cwdInfo.isDirectory()) denyAttachment();
		const trustedCwd = await readOnlyWorkspacePath(ctx, normCwd);
		if (!matchesCanonicalOrDarwinAlias(resolve(normCwd), trustedCwd, foldPath)) denyAttachment();
		baseDir = trustedCwd;
	} else {
		const uniqueRoot = pickUniqueActiveWorkspaceRoot(ctx.workspaceRoots);
		if (!uniqueRoot) denyAttachment();
		baseDir = await readOnlyWorkspacePath(ctx, uniqueRoot);
	}
	const unresolved = resolve(baseDir, normalizedRel);
	assertAllowedAttachmentLocation(unresolved);
	const linfo = lstatSync(unresolved, { throwIfNoEntry: false });
	if (!linfo || linfo.isSymbolicLink() || !linfo.isFile()) denyAttachment();
	const safe = await resolveReadFilePath(ctx, normalizedRel, baseDir);
	if (!matchesCanonicalOrDarwinAlias(unresolved, safe, foldPath)) denyAttachment();
	await publicPath(ctx, safe);
	assertAllowedAttachmentLocation(safe);
	return safe;
}

async function isAuthorizedByWorkspace(
	ctx: NshHostContext,
	rawPath: string,
	cwd: string | undefined,
	canonicalTarget: string,
): Promise<boolean> {
	try {
		const safe = await resolveReadFilePath(ctx, rawPath, cwd);
		return safe === canonicalTarget;
	} catch {
		return false;
	}
}

/**
 * Authorizes an attachment thumbnail request via three least-privilege paths:
 * A) Selected/dropped by the user in the current host process
 * B) Located within an authorized workspace / trusted project / Knowledge Vault root
 * C) Referenced in a historical user message of the specified `sessionId`
 *
 * Always enforces `assertAllowedAttachmentLocation`, `publicPath`, and non-symlink regular file
 * verification. Fails closed with a uniform sanitized error to prevent path/existence oracles.
 */
export async function authorizeAttachmentThumbnailPath(
	ctx: NshHostContext,
	input: ParsedAttachmentThumbnailInput,
): Promise<string> {
	if (hasPathTraversal(input.path)) {
		denyAttachment();
	}
	let normalized: string;
	try {
		normalized = normalizeWorkspacePathInput(input.path);
	} catch {
		denyAttachment();
	}
	if (PARENT_TRAVERSAL_RE.test(normalized)) {
		denyAttachment();
	}

	// Relative paths can only be authorized via workspace/vault roots (Path B).
	if (!isAbsolute(normalized)) {
		try {
			return await authorizeRelativeWorkspacePath(ctx, normalized, input.cwd);
		} catch {
			denyAttachment();
		}
	}

	const absNormalized = resolve(normalized);
	try {
		assertAllowedAttachmentLocation(normalized);
		assertAllowedAttachmentLocation(absNormalized);
	} catch {
		denyAttachment();
	}
	const linfo = lstatSync(normalized, { throwIfNoEntry: false });
	if (!linfo || linfo.isSymbolicLink() || !linfo.isFile()) {
		denyAttachment();
	}
	const canonical = await realpath(normalized).catch(() => "");
	if (!canonical || hasUnsafeControlChars(canonical)) {
		denyAttachment();
	}
	if (!matchesCanonicalOrDarwinAlias(absNormalized, canonical, foldPath)) {
		denyAttachment();
	}
	try {
		await publicPath(ctx, canonical);
		assertAllowedAttachmentLocation(canonical);
	} catch {
		denyAttachment();
	}

	// Path A: selected/dropped in current process
	if (isSelectedAttachmentPath(ctx, canonical)) {
		return canonical;
	}
	// Path B: inside authorized workspace / trusted project / Knowledge Vault root
	if (await isAuthorizedByWorkspace(ctx, canonical, input.cwd, canonical)) {
		return canonical;
	}
	// Path C: historical user message attachment in verified sessionId
	if (input.sessionId && (await isAuthorizedBySessionHistory(ctx, input.sessionId, canonical))) {
		return canonical;
	}

	denyAttachment();
}
