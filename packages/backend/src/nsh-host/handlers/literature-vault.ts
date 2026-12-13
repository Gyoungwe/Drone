import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { privateState } from "../state";
import {
	type LiteratureExcerptPayload,
	type LiteratureRecord,
	type NshHostContext,
	NshHostError,
} from "../types";
import {
	assertPathWithinRoots,
	publicPath,
	readBounded,
	resolveCanonicalPath,
	writeChecked,
} from "./workspace";

interface VaultEntry {
	id: string;
	name: string;
	path: string;
	active: boolean;
}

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

const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function sanitizeFileSlug(raw: string): string {
	const stripped = Array.from(raw, (ch) => (ch.charCodeAt(0) < 0x20 ? " " : ch)).join("");
	const cleaned = stripped
		.replaceAll(/[<>:"/\\|?*]/g, " ")
		.replaceAll(/\.{2,}/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim()
		.replace(/^[.\s]+|[.\s]+$/g, "")
		.slice(0, 80)
		.replace(/[.\s]+$/g, "");
	if (!cleaned) return "literature-note";
	return WINDOWS_RESERVED_RE.test(cleaned) ? `note-${cleaned}` : cleaned;
}

export function toPosixPath(p: string): string {
	return p.replaceAll("\\", "/");
}

function yamlString(value: string): string {
	return JSON.stringify(value.replaceAll(/\r?\n/g, " ").trim());
}

function buildExcerptSection(payload: LiteratureExcerptPayload): string {
	const lines: string[] = [];
	const pageLabel = typeof payload.page === "number" && payload.page >= 1 ? ` (p.${payload.page})` : "";
	if (payload.quote?.trim()) {
		lines.push(
			`## Excerpt${pageLabel}`,
			"",
			...payload.quote
				.trim()
				.split(/\r?\n/)
				.map((l) => `> ${l}`),
			"",
		);
	}
	if (payload.translation?.trim()) {
		lines.push("## Translation", "", payload.translation.trim(), "");
	}
	if (payload.qaSummary?.trim()) {
		lines.push("## Q&A Summary", "", payload.qaSummary.trim(), "");
	}
	return lines.join("\n").trim();
}

function buildNewNoteMarkdown(
	record: LiteratureRecord,
	noteTitle: string,
	payload: LiteratureExcerptPayload,
): string {
	const tags = [
		"literature",
		...(record.category ? [record.category] : []),
		...(payload.tags ?? []).map((t) => String(t).trim()).filter(Boolean),
	];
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
	const section = buildExcerptSection(payload);
	return `${frontmatter}\n\n# ${noteTitle}\n\n${section}\n`;
}

async function assertNoSymlinkPath(vaultRoot: string, absPath: string): Promise<void> {
	const rel = relative(vaultRoot, absPath);
	let current = vaultRoot;
	for (const segment of rel.split(/[\\/]+/).filter(Boolean)) {
		current = join(current, segment);
		const info = await lstat(current).catch((err: NodeJS.ErrnoException) => {
			if (err.code !== "ENOENT") throw err;
			return null;
		});
		if (info?.isSymbolicLink())
			throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed in Vault");
	}
}

export async function saveExcerptToVault(
	ctx: NshHostContext,
	record: LiteratureRecord,
	rawPayload: unknown,
): Promise<{ path: string; title: string }> {
	const payload = (
		rawPayload && typeof rawPayload === "object" ? rawPayload : {}
	) as LiteratureExcerptPayload;
	const hasContent = Boolean(
		payload.quote?.trim() || payload.translation?.trim() || payload.qaSummary?.trim(),
	);
	if (!hasContent) throw new NshHostError("INVALID_ARGS", "Provide quote, translation, or qaSummary to save");
	const vaultRoot = await resolveBoundVaultRoot(ctx);
	await mkdir(vaultRoot, { recursive: true });
	const rawTitle = payload.title?.trim() || record.title || "Literature Note";
	const noteTitle = rawTitle.replaceAll(/[\r\n]+/g, " ").trim() || "Literature Note";
	const relCandidate = join("Literature", `${sanitizeFileSlug(noteTitle)}.md`);
	const target = resolve(vaultRoot, relCandidate);
	const absPath = await assertPathWithinRoots(target, [vaultRoot]);
	if (!absPath.endsWith(".md")) throw new NshHostError("INVALID_PATH", "Expected Markdown target");
	await assertNoSymlinkPath(vaultRoot, target);
	if (absPath !== target) throw new NshHostError("INVALID_PATH", "Symbolic links are not allowed in Vault");
	await publicPath(ctx, absPath, true);
	await mkdir(dirname(absPath), { recursive: true });
	if (existsSync(absPath)) {
		const targetInfo = await lstat(absPath);
		if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
			throw new NshHostError("INVALID_PATH", "Expected regular Markdown file in Vault");
		}
	}
	const nextContent = existsSync(absPath)
		? `${(await readBounded(absPath)).trimEnd()}\n\n---\n\n${buildExcerptSection(payload)}\n`
		: buildNewNoteMarkdown(record, noteTitle, payload);
	await writeChecked(absPath, nextContent, [vaultRoot]);
	return { path: toPosixPath(relative(vaultRoot, absPath)), title: noteTitle };
}
