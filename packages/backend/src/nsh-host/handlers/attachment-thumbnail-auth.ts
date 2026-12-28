import { lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { WorkspaceReadAttachmentThumbnailInput } from "@gyoungwe/drone-contracts/nsh-protocol";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { type NshHostContext, NshHostError } from "../types";
import {
	assertAllowedAttachmentLocation,
	isSelectedAttachmentPath,
	normalizePreselectedPath,
} from "./conversation-files";
import { publicPath, resolveReadFilePath } from "./workspace";
import {
	hasUnsafeControlChars,
	matchesCanonicalOrDarwinAlias,
	normalizeWorkspacePathInput,
} from "./workspace-path-resolve";

export const DEFAULT_ATTACHMENT_MAX_WIDTH = 160;
export const MIN_ATTACHMENT_MAX_WIDTH = 32;
export const MAX_ATTACHMENT_MAX_WIDTH = 1600;

const ATTACHMENT_UNREADABLE_MSG = "Attachment is not available";
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const ATTACHMENTS_BLOCK_RE = /\[Attachments:\s*([^\]]+)\]/g;
const ATTACHMENTS_SPLIT_RE = /,\s+(?=(?:\/|[A-Za-z]:[\\/]|file:\/\/|~\/))/;

export interface ParsedAttachmentThumbnailInput {
	readonly path: string;
	readonly sessionId?: string;
	readonly cwd?: string;
	readonly maxWidth: number;
}

function denyAttachment(): never {
	throw new NshHostError("ATTACHMENT_UNREADABLE", ATTACHMENT_UNREADABLE_MSG);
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

export function extractUserAttachmentPaths(text: string): string[] {
	const results: string[] = [];
	ATTACHMENTS_BLOCK_RE.lastIndex = 0;
	for (const match of text.matchAll(ATTACHMENTS_BLOCK_RE)) {
		const inner = match[1]?.trim();
		if (!inner) continue;
		for (const item of inner.split(ATTACHMENTS_SPLIT_RE)) {
			const trimmed = item.trim();
			if (trimmed && !hasUnsafeControlChars(trimmed)) {
				results.push(trimmed);
			}
		}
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
	const rawMessages =
		(await sessions.peekSessionMessages?.(sessionId, found).catch(() => null)) ??
		(await sessions.getSessionMessages?.(sessionId).catch(() => null));
	if (!Array.isArray(rawMessages) || rawMessages.length === 0) return false;

	for (const msg of rawMessages) {
		if (msg?.role !== "user") continue;
		const sources: string[] = [];
		if (typeof msg.text === "string" && msg.text.includes("[Attachments:")) {
			sources.push(msg.text);
		}
		if (typeof msg.sourceText === "string" && msg.sourceText.includes("[Attachments:")) {
			sources.push(msg.sourceText);
		}
		for (const src of sources) {
			for (const rawPath of extractUserAttachmentPaths(src)) {
				if (PARENT_TRAVERSAL_RE.test(rawPath)) continue;
				let normalized: string;
				try {
					normalized = normalizePreselectedPath(rawPath);
				} catch {
					continue;
				}
				const info = lstatSync(normalized, { throwIfNoEntry: false });
				if (!info || info.isSymbolicLink() || !info.isFile()) continue;
				const resolved = await realpath(normalized).catch(() => "");
				if (resolved && resolved === canonicalTarget) {
					return true;
				}
			}
		}
	}
	return false;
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
	if (PARENT_TRAVERSAL_RE.test(input.path)) {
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
			const safe = await resolveReadFilePath(ctx, input.path, input.cwd);
			const info = lstatSync(safe, { throwIfNoEntry: false });
			if (!info || info.isSymbolicLink() || !info.isFile()) denyAttachment();
			await publicPath(ctx, safe);
			assertAllowedAttachmentLocation(safe);
			return safe;
		} catch {
			denyAttachment();
		}
	}

	try {
		assertAllowedAttachmentLocation(normalized);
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
	if (!matchesCanonicalOrDarwinAlias(resolve(normalized), canonical, foldPath)) {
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
