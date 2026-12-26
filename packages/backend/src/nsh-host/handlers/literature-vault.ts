import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { atomicWriteFile } from "../../atomic-write";
import { privateState } from "../state";
import {
	type LiteratureAnnotation,
	type LiteratureAnnotationColor,
	type LiteratureAnnotationKind,
	type LiteratureExcerptPayload,
	type LiteratureExportAnnotationsOptions,
	type LiteratureRecord,
	type NshHostContext,
	NshHostError,
} from "../types";
import { assertPathWithinRoots, publicPath, resolveCanonicalPath } from "./workspace";

interface VaultEntry {
	id: string;
	name: string;
	path: string;
	active: boolean;
}

const COLOR_LABELS: Record<LiteratureAnnotationColor, string> = {
	yellow: "Yellow · Key Finding",
	green: "Green · Method",
	blue: "Blue · Reference",
	pink: "Pink · Caveat",
	purple: "Purple · Idea",
};

const KIND_LABELS: Record<LiteratureAnnotationKind, string> = {
	highlight: "Highlight",
	area: "Area",
	note: "Note",
	underline: "Underline",
	bookmark: "Bookmark",
};

async function resolveBoundVaultRoot(ctx: NshHostContext): Promise<string> {
	const vaults = privateState<VaultEntry[]>(
		ctx,
		`vaults-${createHash("sha256").update(ctx.defaultCwd).digest("hex")}`,
		() => [],
	);
	const rows = await vaults.read();
	if (rows.length > 0) {
		const active = rows.find((row) => row.active);
		if (!active) throw new NshHostError("VAULT_NOT_BOUND", "Bind a knowledge vault first");
		const canonical = await assertPathWithinRoots(active.path, ctx.workspaceRoots);
		if (canonical !== active.path) throw new NshHostError("INVALID_PATH", "Vault path changed");
		await publicPath(ctx, canonical, true);
		return canonical;
	}
	const binding = await ctx.backend.knowledgeRead?.query("binding", {}, ctx.defaultCwd);
	if (!binding || typeof binding !== "object" || !("vault" in binding) || typeof binding.vault !== "string") {
		throw new NshHostError("VAULT_NOT_BOUND", "Bind a knowledge vault first");
	}
	if (!isAbsolute(binding.vault)) throw new NshHostError("INVALID_PATH", "Expected absolute Vault path");
	return publicPath(ctx, await resolveCanonicalPath(binding.vault), true);
}

const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\s*\..*)?$/i;
export const MAX_NOTE_BYTES = 8 * 1024 * 1024;

export function sanitizeFileSlug(raw: string): string {
	const stripped = Array.from(raw, (ch) => {
		const code = ch.charCodeAt(0);
		return code < 0x20 || code === 0x7f ? " " : ch;
	}).join("");
	const cleaned = stripped
		.replaceAll(/[<>:"/\\|?*]/g, " ")
		.replaceAll(/\.{2,}/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim()
		.replaceAll(/^[.\s]+|[.\s]+$/g, "")
		.slice(0, 80)
		.replaceAll(/[.\s]+$/g, "");
	if (!cleaned) return "literature-note";
	return WINDOWS_RESERVED_RE.test(cleaned) ? `note-${cleaned}` : cleaned;
}

export function toPosixPath(p: string): string {
	return p.replaceAll("\\", "/");
}

function cleanSingleLine(value: string): string {
	return value.replaceAll(/[\r\n\u2028\u2029]+/g, " ").trim();
}

function yamlString(value: string): string {
	return JSON.stringify(cleanSingleLine(value));
}

function quoteLines(text: string): string[] {
	return text
		.trim()
		.split(/\r\n|\r|\n/)
		.map((l) => `> ${l}`);
}

function buildExcerptSection(payload: LiteratureExcerptPayload): string {
	const lines: string[] = [];
	const pageLabel =
		typeof payload.page === "number" && Number.isSafeInteger(payload.page) && payload.page >= 1
			? ` (p.${payload.page})`
			: "";
	if (payload.quote?.trim()) {
		lines.push(`## Excerpt${pageLabel}`, "", ...quoteLines(payload.quote), "");
	}
	if (payload.translation?.trim()) {
		lines.push("## Translation", "", payload.translation.trim(), "");
	}
	if (payload.qaSummary?.trim()) {
		lines.push("## Q&A Summary", "", payload.qaSummary.trim(), "");
	}
	return lines.join("\n").trim();
}

function buildAnnotationsSection(
	record: LiteratureRecord,
	annotations: readonly LiteratureAnnotation[],
	includeAbstract: boolean,
): string {
	const lines: string[] = [];
	if (includeAbstract) {
		const abstractText = record.abstractZh?.trim() || record.abstractEn?.trim();
		if (abstractText) lines.push("## Abstract", "", abstractText, "");
	}
	lines.push("## Annotations", "");
	for (const ann of annotations) {
		const kindLabel = KIND_LABELS[ann.kind] ?? ann.kind;
		const colorLabel = COLOR_LABELS[ann.color] ?? ann.color;
		lines.push(`### p.${ann.page} · [${kindLabel}] (${colorLabel})`, "");
		if (ann.quote.trim()) {
			lines.push(...quoteLines(ann.quote), "");
		}
		const body = (ann.comment ?? ann.note ?? "").trim();
		if (body) {
			lines.push(body, "");
		}
	}
	return lines.join("\n").trim();
}

function buildNewNoteMarkdown(
	record: LiteratureRecord,
	noteTitle: string,
	section: string,
	rawTags?: readonly string[],
): string {
	const extraTags = Array.isArray(rawTags)
		? rawTags
				.filter((t): t is string => typeof t === "string")
				.map((t) => cleanSingleLine(t).slice(0, 64))
				.filter(Boolean)
		: [];
	const tags = ["literature", ...(record.category ? [cleanSingleLine(record.category)] : []), ...extraTags];
	const uniqueTags = [...new Set(tags)].slice(0, 16);
	const frontmatter = [
		"---",
		`title: ${yamlString(noteTitle)}`,
		`authors: ${yamlString(record.authors)}`,
		`year: ${Number.isFinite(record.year) ? record.year : 0}`,
		`doi: ${yamlString(record.doi)}`,
		`tags: [${uniqueTags.map(yamlString).join(", ")}]`,
		"---",
	].join("\n");
	return `${frontmatter}\n\n# ${noteTitle}\n\n${section}\n`;
}

async function assertNoSymlinkPath(vaultRoot: string, absPath: string): Promise<void> {
	const rootInfo = await lstat(vaultRoot).catch((err: NodeJS.ErrnoException) => {
		if (err.code !== "ENOENT") throw err;
		return null;
	});
	if (rootInfo?.isSymbolicLink() || (rootInfo && !rootInfo.isDirectory())) {
		throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed in Vault");
	}
	const rel = relative(vaultRoot, absPath);
	if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
		throw new NshHostError("PATH_OUTSIDE_WORKSPACE", "Target path escapes Vault root");
	}
	const segments = rel.split(/[\\/]+/).filter(Boolean);
	let current = vaultRoot;
	for (let i = 0; i < segments.length; i += 1) {
		current = join(current, segments[i] ?? "");
		const info = await lstat(current).catch((err: NodeJS.ErrnoException) => {
			if (err.code !== "ENOENT") throw err;
			return null;
		});
		if (!info) continue;
		if (info.isSymbolicLink()) {
			throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed in Vault");
		}
		const isLeaf = i === segments.length - 1;
		if (!isLeaf && !info.isDirectory()) {
			throw new NshHostError("INVALID_PATH", "Expected directory along Vault path");
		}
		if (isLeaf && !info.isFile()) {
			throw new NshHostError("INVALID_PATH", "Expected regular Markdown file in Vault");
		}
	}
}

async function readNoteNoFollow(absPath: string): Promise<string | null> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(absPath, flags);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT") return null;
		if (code === "ELOOP") throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed in Vault");
		throw err;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new NshHostError("INVALID_PATH", "Expected regular Markdown file in Vault");
		if (info.size > MAX_NOTE_BYTES) {
			throw new NshHostError("INVALID_FILE", "Only regular files up to 8 MiB are supported");
		}
		return await handle.readFile("utf8");
	} finally {
		await handle.close();
	}
}

async function writeLiteratureVaultNote(
	ctx: NshHostContext,
	record: LiteratureRecord,
	rawTitle: string | undefined,
	section: string,
	tags?: readonly string[],
): Promise<{ path: string; title: string }> {
	const vaultRoot = await resolveBoundVaultRoot(ctx);
	await mkdir(vaultRoot, { recursive: true });
	const noteTitle =
		cleanSingleLine(rawTitle?.trim() || record.title || "Literature Note") || "Literature Note";
	const target = resolve(vaultRoot, join("Literature", `${sanitizeFileSlug(noteTitle)}.md`));
	let absPath: string;
	try {
		absPath = await assertPathWithinRoots(target, [vaultRoot]);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			await assertNoSymlinkPath(vaultRoot, target);
		}
		throw err;
	}
	if (!absPath.endsWith(".md")) throw new NshHostError("INVALID_PATH", "Expected Markdown target");
	await assertNoSymlinkPath(vaultRoot, target);
	if (foldPath(absPath) !== foldPath(target)) {
		throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed in Vault");
	}
	await publicPath(ctx, absPath, true);
	await mkdir(dirname(absPath), { recursive: true });
	const existing = await readNoteNoFollow(absPath);
	const nextContent =
		existing !== null
			? `${existing.trimEnd()}\n\n---\n\n${section}\n`
			: buildNewNoteMarkdown(record, noteTitle, section, tags);
	if (Buffer.byteLength(nextContent, "utf8") > MAX_NOTE_BYTES) {
		throw new NshHostError("INVALID_FILE", "Only regular files up to 8 MiB are supported");
	}
	await atomicWriteFile(absPath, nextContent, {
		mode: 0o600,
		beforeCommit: async () => {
			await assertNoSymlinkPath(vaultRoot, target);
			if ((await assertPathWithinRoots(absPath, [vaultRoot])) !== absPath) {
				throw new NshHostError("INVALID_PATH", "Path changed before write");
			}
		},
	});
	if ((await readNoteNoFollow(absPath)) !== nextContent) {
		throw new Error("Write verification failed");
	}
	return { path: toPosixPath(relative(vaultRoot, absPath)), title: noteTitle };
}

function parseExcerptPayload(rawPayload: unknown): LiteratureExcerptPayload {
	const src = (rawPayload && typeof rawPayload === "object" ? rawPayload : {}) as Record<string, unknown>;
	return {
		...(typeof src.title === "string" ? { title: src.title } : {}),
		...(typeof src.quote === "string" ? { quote: src.quote } : {}),
		...(typeof src.translation === "string" ? { translation: src.translation } : {}),
		...(typeof src.qaSummary === "string" ? { qaSummary: src.qaSummary } : {}),
		...(typeof src.page === "number" ? { page: src.page } : {}),
		...(Array.isArray(src.tags) ? { tags: src.tags.filter((t): t is string => typeof t === "string") } : {}),
	};
}

function parseExportOptions(rawOptions: unknown): LiteratureExportAnnotationsOptions {
	if (rawOptions === undefined || rawOptions === null) return {};
	if (typeof rawOptions !== "object" || Array.isArray(rawOptions)) {
		throw new NshHostError("INVALID_ARGS", "Export options must be an object");
	}
	const src = rawOptions as Record<string, unknown>;
	if (src.annotationIds !== undefined) {
		if (!Array.isArray(src.annotationIds) || !src.annotationIds.every((id) => typeof id === "string")) {
			throw new NshHostError("INVALID_ARGS", "annotationIds must be an array of strings");
		}
	}
	return {
		...(Array.isArray(src.annotationIds) ? { annotationIds: src.annotationIds as string[] } : {}),
		...(typeof src.includeAbstract === "boolean" ? { includeAbstract: src.includeAbstract } : {}),
		...(typeof src.title === "string" ? { title: src.title } : {}),
		...(Array.isArray(src.tags) ? { tags: src.tags.filter((t): t is string => typeof t === "string") } : {}),
	};
}

export async function saveExcerptToVault(
	ctx: NshHostContext,
	record: LiteratureRecord,
	rawPayload: unknown,
): Promise<{ path: string; title: string }> {
	const payload = parseExcerptPayload(rawPayload);
	const hasContent = Boolean(
		payload.quote?.trim() || payload.translation?.trim() || payload.qaSummary?.trim(),
	);
	if (!hasContent) throw new NshHostError("INVALID_ARGS", "Provide quote, translation, or qaSummary to save");
	return writeLiteratureVaultNote(ctx, record, payload.title, buildExcerptSection(payload), payload.tags);
}

export async function exportAnnotationsToVault(
	ctx: NshHostContext,
	record: LiteratureRecord,
	annotations: readonly LiteratureAnnotation[],
	rawOptions?: unknown,
): Promise<{ path: string; title: string }> {
	const options = parseExportOptions(rawOptions);
	const filterIds = options.annotationIds ? new Set(options.annotationIds) : null;
	const selected = [...annotations]
		.filter((ann) => !filterIds || filterIds.has(ann.id))
		.sort((a, b) => a.sortIndex.localeCompare(b.sortIndex) || a.createdAt - b.createdAt);
	if (selected.length === 0) {
		throw new NshHostError("INVALID_ARGS", "No annotations to export");
	}
	const section = buildAnnotationsSection(record, selected, options.includeAbstract === true);
	const tags = ["annotations", ...(options.tags ?? [])];
	return writeLiteratureVaultNote(ctx, record, options.title, section, tags);
}
