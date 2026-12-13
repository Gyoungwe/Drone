import { existsSync, lstatSync, realpathSync } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { dailyWorkspaceDir } from "../../memory/placement";
import { protectedRootReason } from "../../project/project-space";
import {
	type KnowledgeDocument,
	type KnowledgeNode,
	type KnowledgeRelationItem,
	type KnowledgeRelations,
	type NshHostContext,
	NshHostError,
} from "../types";
import { assertPathWithinRoots, publicPath, readBounded } from "./workspace";

const HIDDEN_FOLDERS = new Set(
	"indexes templates attachments _templates _index _system _meta system meta assets images 00-system 00-templates 99-templates".split(
		" ",
	),
);
const HIDDEN_FILES = new Set(
	"readme.md index.md _index.md claude.md agents.md moc.md _sidebar.md changelog.md".split(" "),
);
const HIDDEN_META_VALUES = new Set(
	"system index template navigation dashboard attachments generated".split(" "),
);
const HIDDEN_TAGS = new Set(["drone/system", "system", "template", "index"]);

export interface ParsedFrontmatter {
	readonly tags: string[];
	readonly class?: string;
	readonly type?: string;
	readonly status?: string;
}

function unquote(raw: string): string {
	const t = raw.trim();
	const quoted = (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"));
	return quoted ? t.slice(1, -1).trim() : t;
}

function parseBlockTags(lines: readonly string[], start: number): string[] {
	const tags: string[] = [];
	for (let i = start; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		if (!line.trim()) continue;
		const item = line.match(/^\s*-\s+(.+)$/);
		if (!item?.[1]) break;
		const value = unquote(item[1]);
		if (value) tags.push(value);
	}
	return tags;
}

/** Parses YAML frontmatter with CRLF normalization, inline arrays, and multiline tag lists. */
export function parseFrontmatter(content: string): ParsedFrontmatter {
	const match = content.replaceAll(/\r\n?/g, "\n").match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
	if (!match?.[1]) return { tags: [] };
	const lines = match[1].split("\n");
	const tags: string[] = [];
	const meta: { class?: string; type?: string; status?: string } = {};
	for (let i = 0; i < lines.length; i += 1) {
		const kv = (lines[i] ?? "").match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!kv?.[1]) continue;
		const key = kv[1].toLowerCase();
		const rest = (kv[2] ?? "").trim();
		if (key === "tags") {
			if (rest.startsWith("[") && rest.endsWith("]"))
				tags.push(...rest.slice(1, -1).split(",").map(unquote).filter(Boolean));
			else if (rest) {
				const single = unquote(rest);
				if (single) tags.push(single);
			} else tags.push(...parseBlockTags(lines, i + 1));
		} else if ((key === "class" || key === "type" || key === "status") && rest) {
			meta[key] = unquote(rest).toLowerCase();
		}
	}
	return { tags, ...meta };
}

export function parseTags(content: string): string[] {
	return parseFrontmatter(content).tags;
}

export function parseTitle(filePath: string, content: string): string {
	const body = content.replaceAll(/\r\n?/g, "\n").replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "");
	const heading = body.match(/^#\s+(.+)$/m);
	if (heading?.[1]) return heading[1].trim();
	return basename(filePath, extname(filePath));
}

export function isHiddenFolderName(name: string): boolean {
	return name.startsWith(".") || HIDDEN_FOLDERS.has(name.toLowerCase());
}

export function isHiddenFileName(name: string): boolean {
	return name.startsWith(".") || HIDDEN_FILES.has(name.toLowerCase());
}

export function isHiddenNote(fileName: string, content: string): boolean {
	if (isHiddenFileName(fileName)) return true;
	const fm = parseFrontmatter(content);
	if (fm.class && HIDDEN_META_VALUES.has(fm.class)) return true;
	if (fm.type && HIDDEN_META_VALUES.has(fm.type)) return true;
	if (fm.status && HIDDEN_META_VALUES.has(fm.status)) return true;
	return fm.tags.some((tag) => {
		const norm = tag.replace(/^#+/, "").trim().toLowerCase();
		return HIDDEN_TAGS.has(norm) || norm.startsWith("drone/system/");
	});
}

export function expandHomePath(rawPath: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return homedir();
	return trimmed.startsWith("~/") || trimmed.startsWith("~\\") ? join(homedir(), trimmed.slice(2)) : trimmed;
}

/** Composes note Markdown while preserving tags frontmatter even when body starts with an H1 heading. */
export function composeNoteContent(title: string | undefined, body: string, tags: readonly string[]): string {
	const frontmatter = tags.length > 0 ? `---\ntags: [${tags.join(", ")}]\n---\n\n` : "";
	if (/^---\r?\n/.test(body)) return body;
	if (body.startsWith("# ")) return `${frontmatter}${body}`;
	const heading = title ? `# ${title}\n\n` : "";
	return `${frontmatter}${heading}${body}`;
}

export function toPosixRel(vaultRoot: string, absPath: string): string {
	return relative(vaultRoot, absPath).replaceAll("\\", "/");
}

export async function scanTree(root: string, dir: string, includeHidden = false): Promise<KnowledgeNode[]> {
	if (!existsSync(dir)) return [];
	const entries = await readdir(dir, { withFileTypes: true });
	const nodes: KnowledgeNode[] = [];
	for (const entry of entries) {
		if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
		const full = join(dir, entry.name);
		const rel = toPosixRel(root, full);
		if (entry.isDirectory()) {
			if (!includeHidden && isHiddenFolderName(entry.name)) continue;
			const children = await scanTree(root, full, includeHidden);
			if (!includeHidden && children.length === 0) continue;
			nodes.push({ id: rel, path: rel, title: entry.name, kind: "folder", children });
		} else if (entry.isFile() && entry.name.endsWith(".md")) {
			if (!includeHidden && isHiddenFileName(entry.name)) continue;
			const raw = await readBounded(full);
			if (!includeHidden && isHiddenNote(entry.name, raw)) continue;
			nodes.push({ id: rel, path: rel, title: parseTitle(full, raw), kind: "note", tags: parseTags(raw) });
		}
	}
	return nodes.sort((a, b) => a.title.localeCompare(b.title));
}

export async function collectMarkdownFiles(dir: string, includeHidden = true): Promise<string[]> {
	if (!existsSync(dir)) return [];
	const result: string[] = [];
	const entries = await readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!includeHidden && isHiddenFolderName(entry.name)) continue;
			result.push(...(await collectMarkdownFiles(full, includeHidden)));
		} else if (entry.isFile() && entry.name.endsWith(".md")) {
			if (!includeHidden && isHiddenFileName(entry.name)) continue;
			result.push(full);
		}
	}
	return result;
}

export function extractWikiLinks(content: string): string[] {
	const links: string[] = [];
	const re = /\[\[([^\]]+)\]\]/g;
	for (const match of content.matchAll(re)) {
		const raw = match[1]?.split("|")[0]?.split("#")[0]?.trim();
		if (raw) links.push(raw.replace(/\.md$/i, "").toLowerCase());
	}
	return links;
}

export async function computeNoteRelations(
	vaultRoot: string,
	targetRelPath: string,
	targetContent: string,
): Promise<KnowledgeRelations> {
	const normalizedTargetRel = targetRelPath.replaceAll("\\", "/");
	const targetTitle = parseTitle(normalizedTargetRel, targetContent).trim().toLowerCase();
	const targetBase = basename(normalizedTargetRel, extname(normalizedTargetRel)).trim().toLowerCase();
	const targetRelKey = normalizedTargetRel.replace(/\.md$/i, "").toLowerCase();
	const targetKeys = new Set([targetTitle, targetBase, targetRelKey].filter(Boolean));
	const targetTagMap = new Map(parseTags(targetContent).map((t) => [t.toLowerCase(), t]));

	const files = await collectMarkdownFiles(vaultRoot, false);
	const backlinks: KnowledgeRelationItem[] = [];
	const related: KnowledgeRelationItem[] = [];

	for (const file of files) {
		const rel = toPosixRel(vaultRoot, file);
		if (rel === normalizedTargetRel) continue;
		const raw = await readBounded(file);
		if (isHiddenNote(basename(file), raw)) continue;
		const title = parseTitle(file, raw);
		const tags = parseTags(raw);
		const wikiLinks = extractWikiLinks(raw);
		const linksTarget = wikiLinks.some((link) => targetKeys.has(link) || targetKeys.has(basename(link)));
		if (linksTarget) {
			backlinks.push({ path: rel, title, tags });
			continue;
		}
		if (targetTagMap.size > 0 && tags.length > 0) {
			const sharedTags = tags.filter((tag) => targetTagMap.has(tag.toLowerCase()));
			if (sharedTags.length > 0) {
				related.push({ path: rel, title, tags, sharedTags });
			}
		}
	}

	backlinks.sort((a, b) => a.title.localeCompare(b.title));
	related.sort(
		(a, b) => (b.sharedTags?.length ?? 0) - (a.sharedTags?.length ?? 0) || a.title.localeCompare(b.title),
	);
	return { path: normalizedTargetRel, backlinks, related };
}

export function isTimestampMismatch(expectedUpdatedAt: unknown, actualMs: number): boolean {
	if (expectedUpdatedAt === undefined || expectedUpdatedAt === null) return false;
	if (typeof expectedUpdatedAt === "number")
		return Number.isFinite(expectedUpdatedAt) ? Math.floor(expectedUpdatedAt) !== actualMs : true;
	if (typeof expectedUpdatedAt === "string") {
		const trimmed = expectedUpdatedAt.trim();
		if (!trimmed) return true;
		if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.floor(Number(trimmed)) !== actualMs;
		const parsed = Date.parse(trimmed);
		if (Number.isFinite(parsed)) return Math.floor(parsed) !== actualMs;
		return new Date(actualMs).toISOString() !== trimmed;
	}
	return true;
}

export function parseTidyPlanSummary(plan: unknown): {
	issuesFound: number;
	planId?: string;
	revision?: number;
} {
	if (!plan || typeof plan !== "object") throw new Error("Invalid knowledge tidy plan");
	const rec = plan as Record<string, unknown>;
	let issuesFound: number | undefined;
	if (rec.counts && typeof rec.counts === "object")
		issuesFound = Object.values(rec.counts)
			.filter((n): n is number => typeof n === "number")
			.reduce((total, n) => total + n, 0);
	else if (typeof rec.files === "number")
		issuesFound = rec.files + (typeof rec.moves === "number" ? rec.moves : 0);
	if (issuesFound === undefined) throw new Error("Invalid knowledge tidy plan");
	const planId =
		typeof rec.id === "string" ? rec.id : typeof rec.planId === "string" ? rec.planId : undefined;
	const revision = typeof rec.revision === "number" ? rec.revision : undefined;
	return { issuesFound, ...(planId ? { planId } : {}), ...(revision !== undefined ? { revision } : {}) };
}

export function parseTidyApplyResult(applied: unknown): { fixedCount: number; batchId?: string } {
	if (!applied || typeof applied !== "object") return { fixedCount: 0 };
	const rec = applied as Record<string, unknown>;
	const appliedStatus = (item: unknown) => {
		const status = item && typeof item === "object" ? (item as { status?: unknown }).status : undefined;
		return status === "applied" || status === "written";
	};
	const fixedCount = Array.isArray(rec.items)
		? rec.items.filter(appliedStatus).length
		: ([rec.fixedCount, rec.appliedCount, rec.applied].find((n): n is number => typeof n === "number") ?? 0);
	const batchId =
		typeof rec.batchId === "string" ? rec.batchId : typeof rec.id === "string" ? rec.id : undefined;
	return { fixedCount, ...(batchId ? { batchId } : {}) };
}

export async function searchVaultNotes(root: string, query: string): Promise<KnowledgeDocument[]> {
	const files = await collectMarkdownFiles(root);
	const hits: KnowledgeDocument[] = [];
	let remaining = 128 * 1024 - 2;
	for (const file of files) {
		const content = await readBounded(file);
		const index = content.toLowerCase().indexOf(query);
		const path = toPosixRel(root, file);
		if (index < 0 && !path.toLowerCase().includes(query)) continue;
		const start = Math.max(0, index - 128);
		const hit: KnowledgeDocument = {
			path,
			title: parseTitle(file, content).slice(0, 200),
			content: content.slice(start, start + 1024),
			updatedAt: Math.floor((await stat(file)).mtimeMs),
			tags: parseTags(content)
				.slice(0, 16)
				.map((tag) => tag.slice(0, 64)),
		};
		remaining -= Buffer.byteLength(JSON.stringify(hit)) + Number(hits.length > 0);
		if (remaining < 0) break;
		hits.push(hit);
		if (hits.length === 100) break;
	}
	return hits;
}

export function assertNoSymlinkInVaultPath(vaultRoot: string, rawTarget: string): void {
	const segments: string[] = [];
	let cur = resolve(rawTarget);
	let matched = false;
	for (;;) {
		const info = lstatSync(cur, { throwIfNoEntry: false });
		if (info && !info.isSymbolicLink()) {
			try {
				if (realpathSync(cur) === vaultRoot) {
					matched = true;
					break;
				}
			} catch {
				// Ancestor disappeared or is unreadable; continue walking up.
			}
		}
		const parent = dirname(cur);
		if (parent === cur) break;
		segments.unshift(basename(cur));
		cur = parent;
	}
	if (!matched) throw new NshHostError("INVALID_PATH", "Symlink notes are not supported");
	for (const seg of segments) {
		cur = join(cur, seg);
		if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new NshHostError("INVALID_PATH", "Symlink notes are not supported");
	}
}

export async function assertRegularNote(
	rawPath: string,
	vaultRoot: string,
	absPath: string,
	relPath: string,
) {
	assertNoSymlinkInVaultPath(vaultRoot, isAbsolute(rawPath) ? resolve(rawPath) : resolve(vaultRoot, rawPath));
	const info = await lstat(absPath).catch(() => null);
	if (!info) throw new NshHostError("NOT_FOUND", `Knowledge note not found: ${relPath}`);
	if (info.isSymbolicLink() || !info.isFile())
		throw new NshHostError("INVALID_PATH", "Only regular Markdown notes are supported");
}

export async function resolveRenameTarget(source: { vaultRoot: string; absPath: string }, newInput: string) {
	if (!newInput.endsWith(".md")) throw new NshHostError("INVALID_PATH", "Expected Markdown note");
	const rawNewTarget = isAbsolute(newInput) ? resolve(newInput) : resolve(source.vaultRoot, newInput);
	const realParent = await assertPathWithinRoots(dirname(rawNewTarget), [source.vaultRoot]);
	assertNoSymlinkInVaultPath(source.vaultRoot, rawNewTarget);
	const finalTarget = join(realParent, basename(rawNewTarget));
	if (!(await assertPathWithinRoots(finalTarget, [source.vaultRoot])).endsWith(".md"))
		throw new NshHostError("INVALID_PATH", "Expected Markdown target");
	const sourceInfo = lstatSync(source.absPath);
	const existing = lstatSync(finalTarget, { throwIfNoEntry: false });
	if (existing?.isSymbolicLink()) throw new NshHostError("INVALID_PATH", "Symlink target is not supported");
	if (existing && (existing.dev !== sourceInfo.dev || existing.ino !== sourceInfo.ino))
		throw new NshHostError(
			"CONFLICT",
			`Target note already exists: ${toPosixRel(source.vaultRoot, finalTarget)}`,
		);
	return { realParent, finalTarget };
}

export function assertNotProtectedVaultRoot(root: string): void {
	const home = realpathSync.native(homedir());
	const daily = dailyWorkspaceDir(home);
	const tmp = realpathSync.native(tmpdir());
	const fold = (p: string) =>
		process.platform === "darwin" || process.platform === "win32" ? p.normalize("NFC").toLowerCase() : p;
	const fRoot = fold(root);
	const fDaily = fold(daily);
	if (
		protectedRootReason(root, home, daily) ||
		fRoot === fold(tmp) ||
		fRoot === fDaily ||
		fRoot.startsWith(`${fDaily}${sep}`)
	)
		throw new NshHostError("INVALID_PATH", "Protected vault root");
}

export async function validatePersistedVaultRoot(ctx: NshHostContext, rawPath: string): Promise<string> {
	if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0") || !isAbsolute(rawPath))
		throw new NshHostError("INVALID_PATH", "Vault path must be an absolute path");
	const info = lstatSync(rawPath, { throwIfNoEntry: false });
	if (!info || info.isSymbolicLink() || !info.isDirectory())
		throw new NshHostError("INVALID_PATH", "Vault path is not a regular directory");
	let canonical: string;
	try {
		canonical = realpathSync(rawPath);
	} catch {
		throw new NshHostError("INVALID_PATH", "Vault path unavailable");
	}
	if (canonical !== rawPath) throw new NshHostError("INVALID_PATH", "Vault path changed");
	assertNotProtectedVaultRoot(canonical);
	await publicPath(ctx, canonical, true);
	return canonical;
}
