import { existsSync, lstatSync, realpathSync } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { parseFrontmatter as parsePiFrontmatter } from "../../session-engine/sdk";
import {
	type KnowledgeDocument,
	type KnowledgeNode,
	type KnowledgeRelationItem,
	type KnowledgeRelations,
	type NshHostContext,
	NshHostError,
} from "../types";
import { assertPathWithinRoots, readBounded } from "./workspace";

const HIDDEN_FOLDERS = new Set(
	"indexes templates attachments _templates _index _system _meta system meta assets images 00-system 00-templates 99-templates".split(
		" ",
	),
);
const HIDDEN_FILES = new Set(
	"readme.md index.md _index.md claude.md agents.md moc.md _sidebar.md changelog.md".split(" "),
);
const HIDDEN_META = new Set("system index template navigation dashboard attachments generated".split(" "));
const HIDDEN_TAGS = new Set(["drone/system", "system", "template", "index"]);

export interface ParsedFrontmatter {
	readonly tags: string[];
	readonly class?: string;
	readonly type?: string;
	readonly status?: string;
}

const badPath = (msg: string): never => {
	throw new NshHostError("INVALID_PATH", msg);
};

function parseTagValues(value: unknown): string[] {
	const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
	return list
		.map((x) => (typeof x === "string" ? x.trim() : typeof x === "number" ? String(x) : ""))
		.filter(Boolean);
}

/** Parses YAML frontmatter via Pi 1.9 `parseFrontmatter`, normalizing tags and metadata keys. */
export function parseFrontmatter(content: string): ParsedFrontmatter {
	try {
		const { frontmatter } = parsePiFrontmatter<Record<string, unknown>>(content);
		if (!frontmatter || typeof frontmatter !== "object") return { tags: [] };
		const tags: string[] = [];
		const meta: { class?: string; type?: string; status?: string } = {};
		for (const [k, v] of Object.entries(frontmatter)) {
			const key = k.toLowerCase();
			if (key === "tags") tags.push(...parseTagValues(v));
			else if ((key === "class" || key === "type" || key === "status") && typeof v === "string" && v.trim())
				meta[key] = v.trim().toLowerCase();
		}
		return { tags, ...meta };
	} catch {
		return { tags: [] };
	}
}

export const parseTags = (content: string): string[] => parseFrontmatter(content).tags;

export function parseTitle(filePath: string, content: string): string {
	let body = content;
	try {
		body = parsePiFrontmatter(content).body;
	} catch {
		body = content.replaceAll(/\r\n?/g, "\n").replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "");
	}
	return body.match(/^#\s+(.+)$/m)?.[1]?.trim() || basename(filePath, extname(filePath));
}

const isHidden = (n: string, set: ReadonlySet<string>) => n.startsWith(".") || set.has(n.toLowerCase());
const isHiddenNote = (fileName: string, content: string): boolean => {
	if (isHidden(fileName, HIDDEN_FILES)) return true;
	const fm = parseFrontmatter(content);
	if ([fm.class, fm.type, fm.status].some((v) => v && HIDDEN_META.has(v))) return true;
	return fm.tags.some((t) => {
		const n = t.replace(/^#+/, "").trim().toLowerCase();
		return HIDDEN_TAGS.has(n) || n.startsWith("drone/system/");
	});
};

export function expandHomePath(rawPath: string): string {
	const t = rawPath.trim();
	return t === "~" ? homedir() : t.startsWith("~/") || t.startsWith("~\\") ? join(homedir(), t.slice(2)) : t;
}

export function composeNoteContent(title: string | undefined, body: string, tags: readonly string[]): string {
	if (/^---\r?\n/.test(body)) return body;
	const fm = tags.length > 0 ? `---\ntags: [${tags.join(", ")}]\n---\n\n` : "";
	return body.startsWith("# ") ? `${fm}${body}` : `${fm}${title ? `# ${title}\n\n` : ""}${body}`;
}

export const toPosixRel = (root: string, abs: string) => relative(root, abs).replaceAll("\\", "/");

export async function scanTree(root: string, dir: string, includeHidden = false): Promise<KnowledgeNode[]> {
	if (!existsSync(dir)) return [];
	const nodes: KnowledgeNode[] = [];
	for (const e of await readdir(dir, { withFileTypes: true })) {
		if (e.isSymbolicLink() || e.name.startsWith(".")) continue;
		const full = join(dir, e.name);
		const rel = toPosixRel(root, full);
		if (e.isDirectory()) {
			if (!includeHidden && isHidden(e.name, HIDDEN_FOLDERS)) continue;
			const children = await scanTree(root, full, includeHidden);
			if (!includeHidden && children.length === 0) continue;
			nodes.push({ id: rel, path: rel, title: e.name, kind: "folder", children });
		} else if (e.isFile() && e.name.endsWith(".md")) {
			if (!includeHidden && isHidden(e.name, HIDDEN_FILES)) continue;
			const raw = await readBounded(full);
			if (!includeHidden && isHiddenNote(e.name, raw)) continue;
			nodes.push({ id: rel, path: rel, title: parseTitle(full, raw), kind: "note", tags: parseTags(raw) });
		}
	}
	return nodes.sort((a, b) => a.title.localeCompare(b.title));
}

export async function collectMarkdownFiles(dir: string, includeHidden = true): Promise<string[]> {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const e of await readdir(dir, { withFileTypes: true })) {
		if (e.isSymbolicLink() || e.name.startsWith(".")) continue;
		const full = join(dir, e.name);
		if (e.isDirectory()) {
			if (includeHidden || !isHidden(e.name, HIDDEN_FOLDERS))
				out.push(...(await collectMarkdownFiles(full, includeHidden)));
		} else if (e.isFile() && e.name.endsWith(".md") && (includeHidden || !isHidden(e.name, HIDDEN_FILES))) {
			out.push(full);
		}
	}
	return out;
}

const titleOf = (v: unknown, rel: string) => (typeof v === "string" && v ? v : basename(rel, ".md"));

async function queryBound(
	ctx: NshHostContext,
	vaultRoot: string,
	q: "links" | "search",
	input: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
	const svc = ctx.backend.knowledgeRead;
	if (!svc) return null;
	try {
		const b = (await svc.query("binding", {}, ctx.defaultCwd)) as Record<string, unknown> | null;
		if (!b || typeof b.vault !== "string" || realpathSync(b.vault) !== vaultRoot) return null;
		const ov =
			typeof b.revision === "number"
				? null
				: ((await svc.query("overview", {}, ctx.defaultCwd).catch(() => null)) as {
						binding?: { revision?: unknown };
					} | null);
		const revision =
			typeof b.revision === "number"
				? b.revision
				: typeof ov?.binding?.revision === "number"
					? ov.binding.revision
					: 1;
		return (await svc.query(q, { ...input, revision }, ctx.defaultCwd)) as Record<string, unknown> | null;
	} catch {
		return null;
	}
}

async function findSharedTagRelations(
	vaultRoot: string,
	targetRel: string,
	targetContent: string,
	skip: ReadonlySet<string>,
): Promise<KnowledgeRelationItem[]> {
	const tagMap = new Map(parseTags(targetContent).map((t) => [t.toLowerCase(), t]));
	if (tagMap.size === 0) return [];
	const related: KnowledgeRelationItem[] = [];
	for (const file of await collectMarkdownFiles(vaultRoot, false)) {
		const rel = toPosixRel(vaultRoot, file);
		if (rel === targetRel || skip.has(rel)) continue;
		const raw = await readBounded(file);
		if (isHiddenNote(basename(file), raw)) continue;
		const tags = parseTags(raw);
		const sharedTags = tags.filter((t) => tagMap.has(t.toLowerCase()));
		if (sharedTags.length > 0) related.push({ path: rel, title: parseTitle(file, raw), tags, sharedTags });
	}
	return related.sort(
		(a, b) => (b.sharedTags?.length ?? 0) - (a.sharedTags?.length ?? 0) || a.title.localeCompare(b.title),
	);
}

async function delegatedBacklinks(ctx: NshHostContext, vaultRoot: string, norm: string) {
	const res = await queryBound(ctx, vaultRoot, "links", { path: norm });
	if (!res || !Array.isArray(res.incoming)) return null;
	const out: KnowledgeRelationItem[] = [];
	for (const raw of res.incoming) {
		const it = raw as { path?: unknown; title?: unknown; exists?: unknown } | null;
		if (!it || typeof it.path !== "string" || it.exists === false) continue;
		const rel = it.path.replaceAll("\\", "/");
		if (rel !== norm && !isHidden(basename(rel), HIDDEN_FILES))
			out.push({ path: rel, title: titleOf(it.title, rel), tags: [] });
	}
	return out.sort((a, b) => a.title.localeCompare(b.title));
}

export async function resolveNoteRelations(
	ctx: NshHostContext,
	vaultRoot: string,
	targetRel: string,
	targetContent: string,
): Promise<KnowledgeRelations> {
	const norm = targetRel.replaceAll("\\", "/");
	let backlinks = await delegatedBacklinks(ctx, vaultRoot, norm);
	if (!backlinks) {
		const keys = new Set(
			[parseTitle(norm, targetContent), basename(norm, extname(norm)), norm.replace(/\.md$/i, "")]
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean),
		);
		backlinks = [];
		for (const file of await collectMarkdownFiles(vaultRoot, false)) {
			const rel = toPosixRel(vaultRoot, file);
			if (rel === norm) continue;
			const raw = await readBounded(file);
			if (isHiddenNote(basename(file), raw)) continue;
			const hasLink = [...raw.matchAll(/\[\[([^\]]+)\]\]/g)].some((m) => {
				const l = m[1]?.split("|")[0]?.split("#")[0]?.trim().replace(/\.md$/i, "").toLowerCase();
				return Boolean(l && (keys.has(l) || keys.has(basename(l))));
			});
			if (hasLink) backlinks.push({ path: rel, title: parseTitle(file, raw), tags: parseTags(raw) });
		}
		backlinks.sort((a, b) => a.title.localeCompare(b.title));
	}
	const skip = new Set(backlinks.map((b) => b.path));
	return {
		path: norm,
		backlinks,
		related: await findSharedTagRelations(vaultRoot, norm, targetContent, skip),
	};
}

function pushHit(hits: KnowledgeDocument[], hit: KnowledgeDocument, rem: number): number | null {
	const next = rem - Buffer.byteLength(JSON.stringify(hit)) - Number(hits.length > 0);
	if (next < 0) return null;
	hits.push(hit);
	return hits.length === 100 ? null : next;
}

async function delegatedSearch(ctx: NshHostContext, root: string, query: string) {
	const res = await queryBound(ctx, root, "search", { query, limit: 100 });
	if (!res || !Array.isArray(res.hits) || (res.coverage === "uninitialized" && !res.hits.length)) return null;
	const hits: KnowledgeDocument[] = [];
	let rem: number | null = 128 * 1024 - 2;
	for (const raw of res.hits) {
		const it = raw as Record<string, unknown> | null;
		if (!it || typeof it.path !== "string") continue;
		const path = it.path.replaceAll("\\", "/");
		const updatedAt = await stat(resolve(root, path)).then(
			(s) => Math.floor(s.mtimeMs),
			() => 0,
		);
		const content = typeof it.text === "string" ? it.text.slice(0, 1024) : "";
		rem = pushHit(
			hits,
			{ path, title: titleOf(it.title, path).slice(0, 200), content, updatedAt, tags: [] },
			rem,
		);
		if (rem === null) break;
	}
	return hits;
}

export async function searchVault(ctx: NshHostContext, root: string, query: string) {
	const delegated = await delegatedSearch(ctx, root, query);
	if (delegated) return delegated;
	const hits: KnowledgeDocument[] = [];
	let rem: number | null = 128 * 1024 - 2;
	for (const file of await collectMarkdownFiles(root)) {
		const content = await readBounded(file);
		const idx = content.toLowerCase().indexOf(query);
		const path = toPosixRel(root, file);
		if (idx < 0 && !path.toLowerCase().includes(query)) continue;
		const start = Math.max(0, idx - 128);
		const tags = parseTags(content)
			.slice(0, 16)
			.map((t) => t.slice(0, 64));
		const hit = {
			path,
			title: parseTitle(file, content).slice(0, 200),
			content: content.slice(start, start + 1024),
			updatedAt: Math.floor((await stat(file)).mtimeMs),
			tags,
		};
		rem = pushHit(hits, hit, rem);
		if (rem === null) break;
	}
	return hits;
}

export function isTimestampMismatch(expected: unknown, actualMs: number): boolean {
	if (expected === undefined || expected === null) return false;
	if (typeof expected === "number") return !Number.isFinite(expected) || Math.floor(expected) !== actualMs;
	if (typeof expected !== "string") return true;
	const t = expected.trim();
	if (!t) return true;
	if (/^\d+(?:\.\d+)?$/.test(t)) return Math.floor(Number(t)) !== actualMs;
	const parsed = Date.parse(t);
	return Number.isFinite(parsed) ? Math.floor(parsed) !== actualMs : new Date(actualMs).toISOString() !== t;
}

const pickStr = (a: unknown, b: unknown) =>
	typeof a === "string" ? a : typeof b === "string" ? b : undefined;

export function parseTidyPlanSummary(plan: unknown) {
	if (!plan || typeof plan !== "object") throw new Error("Invalid knowledge tidy plan");
	const r = plan as Record<string, unknown>;
	const counts =
		r.counts && typeof r.counts === "object"
			? Object.values(r.counts).filter((n): n is number => typeof n === "number")
			: null;
	const issuesFound = counts
		? counts.reduce((a, b) => a + b, 0)
		: typeof r.files === "number"
			? r.files + (typeof r.moves === "number" ? r.moves : 0)
			: undefined;
	if (issuesFound === undefined) throw new Error("Invalid knowledge tidy plan");
	const planId = pickStr(r.id, r.planId);
	const revision = typeof r.revision === "number" ? r.revision : undefined;
	return { issuesFound, ...(planId ? { planId } : {}), ...(revision !== undefined ? { revision } : {}) };
}

export function parseTidyApplyResult(applied: unknown) {
	if (!applied || typeof applied !== "object") return { fixedCount: 0 };
	const r = applied as Record<string, unknown>;
	const fixedCount = Array.isArray(r.items)
		? r.items.filter((x) =>
				["applied", "written"].includes(String((x as { status?: unknown } | null)?.status)),
			).length
		: ([r.fixedCount, r.appliedCount, r.applied].find((n): n is number => typeof n === "number") ?? 0);
	const batchId = pickStr(r.batchId, r.id);
	return { fixedCount, ...(batchId ? { batchId } : {}) };
}

export function assertNoSymlinkInVaultPath(vaultRoot: string, rawTarget: string): void {
	const segments: string[] = [];
	let cur = resolve(rawTarget);
	let matched = false;
	for (;;) {
		const info = lstatSync(cur, { throwIfNoEntry: false });
		try {
			if (info && !info.isSymbolicLink() && realpathSync(cur) === vaultRoot) {
				matched = true;
				break;
			}
		} catch {
			// Ignore transient/unreadable ancestor while walking up to vaultRoot.
		}
		const parent = dirname(cur);
		if (parent === cur) break;
		segments.unshift(basename(cur));
		cur = parent;
	}
	if (!matched) badPath("Symlink notes are not supported");
	for (const seg of segments) {
		cur = join(cur, seg);
		if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink())
			badPath("Symlink notes are not supported");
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
	if (info.isSymbolicLink() || !info.isFile()) badPath("Only regular Markdown notes are supported");
}

export async function resolveRenameTarget(source: { vaultRoot: string; absPath: string }, newInput: string) {
	if (!newInput.endsWith(".md")) badPath("Expected Markdown note");
	const rawNew = isAbsolute(newInput) ? resolve(newInput) : resolve(source.vaultRoot, newInput);
	const realParent = await assertPathWithinRoots(dirname(rawNew), [source.vaultRoot]);
	assertNoSymlinkInVaultPath(source.vaultRoot, rawNew);
	const finalTarget = join(realParent, basename(rawNew));
	if (!(await assertPathWithinRoots(finalTarget, [source.vaultRoot])).endsWith(".md"))
		badPath("Expected Markdown target");
	const src = lstatSync(source.absPath);
	const existing = lstatSync(finalTarget, { throwIfNoEntry: false });
	if (existing?.isSymbolicLink()) badPath("Symlink target is not supported");
	if (existing && (existing.dev !== src.dev || existing.ino !== src.ino))
		throw new NshHostError(
			"CONFLICT",
			`Target note already exists: ${toPosixRel(source.vaultRoot, finalTarget)}`,
		);
	return { realParent, finalTarget };
}
