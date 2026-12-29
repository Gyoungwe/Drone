import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { atomicWriteFile } from "../../atomic-write";
import { lstatOrNull } from "../../fs-helpers";
import { areSameProjectPathsSync } from "../../project/project-path";
import { droneDir } from "../../storage/drone-dir";
import type {
	ArtifactComment,
	ArtifactCommentAnchor,
	ArtifactCommentAnchorKind,
	ArtifactCommentDeleteResult,
	ArtifactCommentReanchorResult,
	ArtifactCommentRef,
	ArtifactCommentStatus,
	NshHostContext,
	RpcHandler,
} from "../types";
import { NshHostError } from "../types";
import { applyExtendedAnchorFields, assertNoForbiddenKeys } from "./artifact-comment-anchor";
import {
	applyDigestToAnchor,
	computeArtifactDigest,
	MAX_TEXT_REANCHOR_BYTES,
	readArtifactForReanchor,
	toArtifactCommentDigest,
} from "./artifact-comment-digest";
import {
	normalizeArtifactRelativePath,
	optInt,
	optText,
	reanchorComments,
} from "./artifact-comment-reanchor";
import { assertNoSymlinks } from "./literature-pdf";
import { assertPathWithinRoots, publicPath, readOnlyWorkspacePath } from "./workspace";

export { normalizeArtifactRelativePath };
export const MAX_COMMENTS_PER_FILE = 200;
export const MAX_COMMENT_BODY_LENGTH = 2_000;
export const MAX_COMMENT_EXACT_LENGTH = 500;
export const MAX_REANCHOR_FILE_BYTES = MAX_TEXT_REANCHOR_BYTES;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const ANCHOR_KINDS = new Set<string>(
	"lines quote block table_row page image image_pin image_region web_element".split(" "),
);
const COMMENT_STATUSES = new Set<string>(["draft", "submitted", "resolved", "outdated"]);
const writeQueues = new Map<string, Promise<unknown>>();
export const artifactCommentsDir = (ctx: Pick<NshHostContext, "agentDir">): string =>
	join(droneDir(ctx.agentDir), "nsh", "artifact-comments");
export function artifactCommentFilePath(
	ctx: Pick<NshHostContext, "agentDir">,
	canonCwd: string,
	relPath: string,
): string {
	const digest = createHash("sha256").update(`${canonCwd}\0${relPath}`, "utf8").digest("hex");
	return join(artifactCommentsDir(ctx), `${digest}.json`);
}

async function resolveSafeStoreTarget(
	ctx: Pick<NshHostContext, "agentDir">,
	target: string,
	createDir: boolean,
): Promise<string> {
	const dir = artifactCommentsDir(ctx);
	await assertNoSymlinks([droneDir(ctx.agentDir), join(droneDir(ctx.agentDir), "nsh"), dir, target]);
	if (createDir) await mkdir(dir, { recursive: true, mode: 0o700 });
	if (!existsSync(dir)) return target;
	const safe = await assertPathWithinRoots(target, [dir]);
	if (!areSameProjectPathsSync(dirname(safe), await realpath(dir)))
		throw new NshHostError("INVALID_PATH", "Comment storage path escapes managed directory");
	const info = await lstatOrNull(safe);
	if (info && (info.isSymbolicLink() || !info.isFile()))
		throw new NshHostError("INVALID_PATH", "Expected regular comment storage file");
	return safe;
}

async function readStoreRaw(safeTarget: string): Promise<ArtifactComment[]> {
	const info = await lstatOrNull(safeTarget);
	if (!info) return [];
	if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_REANCHOR_FILE_BYTES)
		throw new NshHostError("INVALID_PATH", "Invalid artifact comments storage file");
	try {
		const parsed = JSON.parse(await readFile(safeTarget, "utf8")) as unknown;
		if (!Array.isArray(parsed)) throw new Error("not-array");
		return parsed as ArtifactComment[];
	} catch {
		throw new NshHostError("INVALID_DATA", "Corrupted or invalid artifact comments file");
	}
}
const writeStore = (safeTarget: string, list: readonly ArtifactComment[]) =>
	atomicWriteFile(safeTarget, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
function withLockedStore<T>(
	ctx: Pick<NshHostContext, "agentDir">,
	storePath: string,
	createDir: boolean,
	fn: (safe: string, list: ArtifactComment[]) => Promise<T>,
): Promise<T> {
	const next = (writeQueues.get(storePath) ?? Promise.resolve()).then(async () => {
		const safe = await resolveSafeStoreTarget(ctx, storePath, createDir);
		return fn(safe, await readStoreRaw(safe));
	});
	const tracked = next
		.catch(() => undefined)
		.finally(() => {
			if (writeQueues.get(storePath) === tracked) writeQueues.delete(storePath);
		});
	writeQueues.set(storePath, tracked);
	return next;
}

async function resolveTarget(ctx: NshHostContext, rawInput: unknown) {
	if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput))
		throw new NshHostError("INVALID_ARGS", "Comment payload must be an object");
	const input = rawInput as Record<string, unknown>;
	assertNoForbiddenKeys(input, "comment");
	if (typeof input.projectCwd !== "string" || !input.projectCwd.trim())
		throw new NshHostError("INVALID_ARGS", "Missing projectCwd");
	const canonCwd = await readOnlyWorkspacePath(ctx, input.projectCwd);
	const relPath = normalizeArtifactRelativePath(input.relativePath);
	const rawAbsPath = resolve(canonCwd, relPath);
	const absPath = await publicPath(ctx, await assertPathWithinRoots(rawAbsPath, [canonCwd]));
	return {
		input,
		canonCwd,
		relPath,
		rawAbsPath,
		absPath,
		storePath: artifactCommentFilePath(ctx, canonCwd, relPath),
	};
}

export function parseArtifactCommentAnchor(raw: unknown): ArtifactCommentAnchor {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Comment anchor must be an object");
	const a = raw as Record<string, unknown>;
	assertNoForbiddenKeys(a, "anchor");
	if (typeof a.kind !== "string" || !ANCHOR_KINDS.has(a.kind as ArtifactCommentAnchorKind))
		throw new NshHostError("INVALID_ARGS", "Invalid comment anchor kind");
	const startLine = optInt(a.startLine, "startLine", 1);
	const endLine = optInt(a.endLine, "endLine", 1);
	const startOffset = optInt(a.startOffset, "startOffset", 0);
	const endOffset = optInt(a.endOffset, "endOffset", 0);
	if (
		(startLine !== undefined && endLine !== undefined && endLine < startLine) ||
		(startOffset !== undefined && endOffset !== undefined && endOffset < startOffset)
	)
		throw new NshHostError("INVALID_ARGS", "Invalid anchor range");
	if (a.fileSha256 !== undefined && (typeof a.fileSha256 !== "string" || !SHA256_RE.test(a.fileSha256)))
		throw new NshHostError("INVALID_ARGS", "Invalid anchor fileSha256");
	const out: { -readonly [K in keyof ArtifactCommentAnchor]: ArtifactCommentAnchor[K] } = {
		kind: a.kind as ArtifactCommentAnchorKind,
	};
	if (startLine !== undefined) out.startLine = startLine;
	if (endLine !== undefined) out.endLine = endLine;
	if (startOffset !== undefined) out.startOffset = startOffset;
	if (endOffset !== undefined) out.endOffset = endOffset;
	const page = optInt(a.page, "page", 1);
	if (page !== undefined) out.page = page;
	for (const [k, max] of [
		["heading", 200],
		["exact", MAX_COMMENT_EXACT_LENGTH],
		["prefix", 128],
		["suffix", 128],
	] as const) {
		const v = optText(a[k], k, max);
		if (v !== undefined) out[k] = v;
	}
	if (typeof a.fileSha256 === "string") out.fileSha256 = a.fileSha256.toLowerCase();
	applyExtendedAnchorFields(out.kind, a, out);
	return out;
}

function parseBody(raw: unknown): string {
	if (typeof raw !== "string") throw new NshHostError("INVALID_ARGS", "Comment body must be a string");
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0") || trimmed.length > MAX_COMMENT_BODY_LENGTH)
		throw new NshHostError("INVALID_ARGS", "Invalid comment body");
	return trimmed;
}
function parseOptId(raw: unknown, field: string): string | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || !raw.trim() || raw.length > 128 || hasControlChar(raw))
		throw new NshHostError("INVALID_ARGS", `Invalid ${field}`);
	return raw.trim();
}
function requireId(raw: unknown): string {
	const id = parseOptId(raw, "id");
	if (!id) throw new NshHostError("INVALID_ARGS", "Missing comment id");
	return id;
}
function parseStatus(raw: unknown): ArtifactCommentStatus {
	if (typeof raw !== "string" || !COMMENT_STATUSES.has(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid comment status");
	return raw as ArtifactCommentStatus;
}
function filterComments(
	list: readonly ArtifactComment[],
	sessionId?: string,
	statusFilter?: ArtifactCommentStatus | readonly ArtifactCommentStatus[],
): ArtifactComment[] {
	const statuses =
		statusFilter === undefined
			? null
			: new Set(Array.isArray(statusFilter) ? statusFilter.map(parseStatus) : [parseStatus(statusFilter)]);
	return list
		.filter((c) => (!sessionId || c.sessionId === sessionId) && (!statuses || statuses.has(c.status)))
		.sort((a, b) => a.createdAt - b.createdAt);
}

async function listAllForProject(ctx: Pick<NshHostContext, "agentDir">, canonCwd: string) {
	const dir = artifactCommentsDir(ctx);
	await assertNoSymlinks([droneDir(ctx.agentDir), join(droneDir(ctx.agentDir), "nsh"), dir]);
	if (!existsSync(dir)) return [];
	const results: ArtifactComment[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const filePath = join(dir, entry.name);
		const info = await lstat(filePath).catch(() => null);
		if (!info || info.isSymbolicLink() || !info.isFile()) continue;
		for (const row of await readStoreRaw(filePath).catch(() => []))
			if (row.projectCwd === canonCwd) results.push(row);
	}
	return results;
}

export async function markCommentsSubmitted(
	ctx: NshHostContext,
	projectCwd: string,
	refs: readonly ArtifactCommentRef[],
	submittedMessageId: string,
): Promise<number> {
	if (refs.length === 0) return 0;
	const canonCwd = await readOnlyWorkspacePath(ctx, projectCwd);
	const byFile = new Map<string, Set<string>>();
	for (const ref of refs) {
		const rel = normalizeArtifactRelativePath(ref.relativePath);
		byFile.set(rel, (byFile.get(rel) ?? new Set()).add(ref.id));
	}
	let updated = 0;
	for (const [rel, ids] of byFile) {
		const path = artifactCommentFilePath(ctx, canonCwd, rel);
		updated += await withLockedStore(ctx, path, false, async (safe, list) => {
			let changed = 0;
			const now = Date.now();
			const next = list.map((item) => {
				if (!ids.has(item.id) || item.status !== "draft") return item;
				changed += 1;
				return { ...item, status: "submitted" as const, submittedMessageId, updatedAt: now };
			});
			if (changed > 0) await writeStore(safe, next);
			return changed;
		});
	}
	return updated;
}

async function listComments(ctx: NshHostContext, rawInput: unknown): Promise<ArtifactComment[]> {
	const input = (rawInput ?? {}) as Record<string, unknown>;
	if (typeof input.projectCwd !== "string" || !input.projectCwd.trim())
		throw new NshHostError("INVALID_ARGS", "Missing projectCwd");
	const sessionId = parseOptId(input.sessionId, "sessionId");
	const status = input.status as ArtifactCommentStatus | readonly ArtifactCommentStatus[] | undefined;
	if (input.relativePath === undefined) {
		const canonCwd = await readOnlyWorkspacePath(ctx, input.projectCwd);
		return filterComments(await listAllForProject(ctx, canonCwd), sessionId, status);
	}
	const { canonCwd, rawAbsPath, storePath } = await resolveTarget(ctx, input);
	if (input.reanchor !== false) {
		const file = await readArtifactForReanchor(rawAbsPath, false, undefined, canonCwd);
		if (file) {
			const list = await withLockedStore(ctx, storePath, false, async (safe, stored) => {
				if (stored.length === 0) return stored;
				const res = reanchorComments(file.text, file.sha256, stored, Date.now(), file);
				if (res.changed) await writeStore(safe, res.comments);
				return res.comments;
			});
			return filterComments(list, sessionId, status);
		}
	}
	return filterComments(
		await readStoreRaw(await resolveSafeStoreTarget(ctx, storePath, false)),
		sessionId,
		status,
	);
}

const normalizeAnchorForEq = (a: ArtifactCommentAnchor) =>
	a.artifactDigest ? { ...a, artifactDigest: { ...a.artifactDigest, capturedAt: 0 } } : a;

async function saveComment(ctx: NshHostContext, rawInput: unknown): Promise<ArtifactComment> {
	const { input, canonCwd, relPath, rawAbsPath, storePath } = await resolveTarget(ctx, rawInput);
	const parsed = parseArtifactCommentAnchor(input.anchor);
	const body = parseBody(input.body);
	const existingId = parseOptId(input.id, "id");
	const sessionId = parseOptId(input.sessionId, "sessionId");
	const reqStatus = input.status !== undefined ? parseStatus(input.status) : undefined;
	const digest = await computeArtifactDigest(rawAbsPath, undefined, canonCwd);
	const anchor: ArtifactCommentAnchor = digest ? applyDigestToAnchor(parsed, digest) : parsed;
	return withLockedStore(ctx, storePath, true, async (safe, list) => {
		const now = Date.now();
		const idx = existingId ? list.findIndex((item) => item.id === existingId) : -1;
		if (idx < 0 && list.length >= MAX_COMMENTS_PER_FILE)
			throw new NshHostError("LIMIT_EXCEEDED", `Maximum ${MAX_COMMENTS_PER_FILE} comments per file reached`);
		const cur = idx >= 0 ? list[idx] : undefined;
		const reanchoring =
			cur !== undefined &&
			(cur.status === "outdated" ||
				cur.archivedHistory === true ||
				JSON.stringify(normalizeAnchorForEq(cur.anchor)) !== JSON.stringify(normalizeAnchorForEq(anchor)));
		const base = cur
			? reanchoring
				? (({ outdatedReason: _r, outdatedDetectedSha256: _d, archivedHistory: _a, ...rest }) => rest)(cur)
				: cur
			: { id: existingId ?? randomUUID(), projectCwd: canonCwd, relativePath: relPath, createdAt: now };
		const saved: ArtifactComment = {
			...base,
			anchor,
			body,
			...(sessionId !== undefined ? { sessionId } : {}),
			status: reqStatus ?? (reanchoring ? "draft" : (cur?.status ?? "draft")),
			updatedAt: now,
		};
		if (idx >= 0) list[idx] = saved;
		else list.push(saved);
		await writeStore(safe, list);
		return saved;
	});
}

export function createArtifactCommentHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		"comments.list": (rawInput) => listComments(ctx, rawInput),
		"comments.save": (rawInput) => saveComment(ctx, rawInput),
		"comments.delete": async (rawInput): Promise<ArtifactCommentDeleteResult> => {
			const { input, storePath } = await resolveTarget(ctx, rawInput);
			const id = requireId(input.id);
			return withLockedStore(ctx, storePath, false, async (safe, list) => {
				const next = list.filter((item) => item.id !== id);
				if (next.length === list.length) return { deleted: false, id };
				await writeStore(safe, next);
				return { deleted: true, id };
			});
		},
		"comments.resolve": async (rawInput): Promise<ArtifactComment> => {
			const { input, storePath } = await resolveTarget(ctx, rawInput);
			const id = requireId(input.id);
			if (input.archiveHistory !== undefined && typeof input.archiveHistory !== "boolean")
				throw new NshHostError("INVALID_ARGS", "Invalid archiveHistory");
			const reqArch = input.archiveHistory;
			const resolved = input.resolved !== false;
			return withLockedStore(ctx, storePath, false, async (safe, list) => {
				const idx = list.findIndex((item) => item.id === id);
				if (idx < 0) throw new NshHostError("NOT_FOUND", "Artifact comment not found");
				const { archivedHistory: prevArch, ...base } = list[idx] as ArtifactComment;
				const status: ArtifactCommentStatus = resolved
					? "resolved"
					: base.submittedMessageId
						? "submitted"
						: "draft";
				const arch = resolved ? (reqArch ?? prevArch) : undefined;
				const updated: ArtifactComment = {
					...base,
					status,
					...(arch !== undefined ? { archivedHistory: arch } : {}),
					updatedAt: Date.now(),
				};
				list[idx] = updated;
				await writeStore(safe, list);
				return updated;
			});
		},
		"comments.reanchor": async (rawInput): Promise<ArtifactCommentReanchorResult> => {
			const { canonCwd, rawAbsPath, storePath } = await resolveTarget(ctx, rawInput);
			const file = await readArtifactForReanchor(rawAbsPath, true, undefined, canonCwd);
			const artifactDigest = file ? toArtifactCommentDigest(file, file.capturedAt) : undefined;
			return withLockedStore(ctx, storePath, false, async (safe, list) => {
				if (!file || list.length === 0)
					return {
						comments: list,
						fileSha256: file?.sha256,
						...(artifactDigest ? { artifactDigest } : {}),
						reanchoredCount: 0,
						outdatedCount: 0,
					};
				const res = reanchorComments(file.text, file.sha256, list, Date.now(), file);
				if (res.changed) await writeStore(safe, res.comments);
				return { ...res, fileSha256: file.sha256, ...(artifactDigest ? { artifactDigest } : {}) };
			});
		},
	};
}
