import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { CoreProfileItem, MemoryArchiveEntry } from "@gyoungwe/drone-contracts/nsh-protocol";

const ARCHIVE_FILE = ".archive.jsonl";
const ARCHIVE_EXCERPT_MAX_CHARS = 200;
const SAFE_ENTRY_FILE_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}\.md$/u;
const RESERVED_MEMORY_FILES = new Set(["core-profile.md", "memory.md"]);
const CORE_LINE_RE =
	/^-\s+\[id:(cp_[0-9a-f]{8})\]\s+\[locked:(true|false)\]\s+\[cat:([a-z0-9_-]{1,24})\]\s+\[src:([a-z_]+)\]\s+\[at:(\d{4}-\d{2}-\d{2})\]\s+(.+)$/u;
const fileWriteQueues = new Map<string, Promise<unknown>>();

export function enqueueFileWrite<T>(key: string, task: () => T | Promise<T>): Promise<T> {
	const next = (fileWriteQueues.get(key) ?? Promise.resolve()).then(task);
	const tracked = next
		.catch(() => undefined)
		.finally(() => {
			if (fileWriteQueues.get(key) === tracked) fileWriteQueues.delete(key);
		});
	fileWriteQueues.set(key, tracked);
	return next;
}

export type MemoryFsErrorCode = "NOT_FOUND" | "CONFLICT" | "SYMLINK_REFUSED" | "INVALID_ARGS";

export class MemoryFsError extends Error {
	constructor(
		readonly code: MemoryFsErrorCode,
		message: string,
	) {
		super(message);
		this.name = "MemoryFsError";
	}
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export const isSafeMemoryEntryFile = (file: string): boolean =>
	SAFE_ENTRY_FILE_RE.test(file) && !file.includes("..") && !RESERVED_MEMORY_FILES.has(file.toLowerCase());

export const hasLockedFrontmatter = (content: string): boolean => {
	const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
	return Boolean(m?.[1] && /^\s*locked\s*:\s*true\s*$/imu.test(m[1]));
};

export function assertNotSymlinkPath(targetPath: string, expectDir: boolean): void {
	const info = lstatSync(targetPath, { throwIfNoEntry: false });
	if (info && (info.isSymbolicLink() || (expectDir ? !info.isDirectory() : !info.isFile()))) {
		throw new MemoryFsError("SYMLINK_REFUSED", `Refusing symlink or unsafe path: ${targetPath}`);
	}
}

export function atomicWriteTextFile(filePath: string, content: string): void {
	const dir = dirname(filePath);
	assertNotSymlinkPath(dir, true);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertNotSymlinkPath(filePath, false);
	const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	try {
		writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
		if (process.platform !== "win32") chmodSync(tmp, 0o600);
		renameSync(tmp, filePath);
		if (process.platform !== "win32") chmodSync(filePath, 0o600);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

export const nextCoreProfileId = (): string => `cp_${randomBytes(4).toString("hex")}`;

export function readCoreProfileFallback(
	dir: string,
	layer: "global" | "project",
	projectCwd?: string,
): CoreProfileItem[] {
	assertNotSymlinkPath(dir, true);
	const path = join(dir, "core-profile.md");
	assertNotSymlinkPath(path, false);
	if (!existsSync(path)) return [];
	const items: CoreProfileItem[] = [];
	for (const line of readFileSync(path, "utf8").split(/\r?\n/u)) {
		const m = CORE_LINE_RE.exec(line.trim());
		if (!m?.[1] || !m[3] || !m[4] || !m[5] || !m[6]) continue;
		items.push({
			id: m[1],
			layer,
			locked: m[2] === "true",
			category: m[3],
			origin: m[4],
			updatedAt: m[5],
			text: m[6].trim(),
			...(layer === "project" && projectCwd ? { projectCwd } : {}),
		});
	}
	return items;
}

export function writeCoreProfileFallback(
	dir: string,
	maxItems: number,
	items: readonly CoreProfileItem[],
): void {
	const body = items
		.map(
			(i) =>
				`- [id:${i.id}] [locked:${i.locked}] [cat:${i.category}] [src:${i.origin}] [at:${i.updatedAt}] ${i.text}`,
		)
		.join("\n");
	const raw = `---\nv: 1\nkind: core-profile\nmaxItems: ${maxItems}\nupdatedAt: ${new Date().toISOString()}\n---\n${body ? `${body}\n` : ""}`;
	atomicWriteTextFile(join(dir, "core-profile.md"), raw);
}

function formatDemotedCoreProfileTitle(item: Pick<CoreProfileItem, "category" | "text">): string {
	const cleaned = item.text
		.replaceAll(/\p{Cc}/gu, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
	const snippet = cleaned.slice(0, 24).trim();
	return snippet ? `核心画像降级 · ${snippet}` : `核心画像降级 · ${item.category}`;
}

export function writeDemotedCoreProfileFile(
	dir: string,
	item: Pick<CoreProfileItem, "id" | "category" | "origin" | "text"> & { readonly locked?: boolean },
): string {
	if (!CORE_ID_RE.test(item.id))
		throw new MemoryFsError("INVALID_ARGS", `Invalid core profile id: ${item.id}`);
	assertNotSymlinkPath(dir, true);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const title = formatDemotedCoreProfileTitle(item);
	const lockedLine = item.locked ? "locked: true\n" : "";
	const md = `---\nname: ${title}\ntype: user\norigin: ${item.origin}\n${lockedLine}savedAt: ${new Date().toISOString()}\n---\n${item.text}\n`;
	for (let attempt = 0; attempt < 32; attempt += 1) {
		const suffix =
			attempt === 0 ? "" : attempt < 16 ? `_${attempt + 1}` : `_${randomBytes(3).toString("hex")}`;
		const file = `user_demoted_${item.id}${suffix}.md`;
		const filePath = join(dir, file);
		assertNotSymlinkPath(filePath, false);
		try {
			writeFileSync(filePath, md, { encoding: "utf8", mode: 0o600, flag: "wx" });
			if (process.platform !== "win32") chmodSync(filePath, 0o600);
			return file;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
			throw err;
		}
	}
	throw new MemoryFsError("CONFLICT", `Unable to allocate unique demoted file for ${item.id}`);
}

export function removeCoreProfileItemFallback(
	dir: string,
	layer: "global" | "project",
	id: string,
	projectCwd?: string,
): CoreProfileItem | null {
	const items = readCoreProfileFallback(dir, layer, projectCwd);
	const idx = items.findIndex((it) => it.id === id);
	if (idx < 0) return null;
	const [removed] = items.splice(idx, 1);
	if (!removed) return null;
	writeCoreProfileFallback(dir, layer === "project" ? 10 : 30, items);
	return removed;
}

export function upsertCoreProfileFallback(
	dir: string,
	layer: "global" | "project",
	input: { id?: string; category: string; text: string; locked?: boolean; projectCwd?: string },
): {
	readonly item: CoreProfileItem;
	readonly demoted?: { readonly file: string; readonly archiveId: string };
} {
	const max = layer === "project" ? 10 : 30;
	const items = readCoreProfileFallback(dir, layer, input.projectCwd);
	const idx = input.id ? items.findIndex((it) => it.id === input.id) : -1;
	const prev = idx >= 0 ? items[idx] : undefined;
	const saved: CoreProfileItem = {
		id: prev ? prev.id : nextCoreProfileId(),
		layer,
		category: input.category,
		text: input.text,
		locked: input.locked ?? prev?.locked ?? false,
		origin: prev?.origin ?? "user_manual",
		updatedAt: new Date().toISOString().slice(0, 10),
		...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
	};
	let demoted: { readonly file: string; readonly archiveId: string } | undefined;
	if (idx >= 0) items[idx] = saved;
	else {
		if (items.length >= max) {
			const victimIdx = items.findIndex((it) => !it.locked);
			if (victimIdx < 0) throw new MemoryFsError("INVALID_ARGS", "All core profile items are locked");
			const [victim] = items.splice(victimIdx, 1);
			if (victim) {
				const file = writeDemotedCoreProfileFile(dir, victim);
				demoted = { file, archiveId: `arc_${randomUUID().slice(0, 12)}` };
			}
		}
		items.push(saved);
	}
	writeCoreProfileFallback(dir, max, items);
	return { item: saved, ...(demoted ? { demoted } : {}) };
}

export function toggleCoreProfileLockFallback(
	dir: string,
	layer: "global" | "project",
	id: string,
	locked: boolean,
	updatedAt: string,
	projectCwd?: string,
): boolean {
	const items = readCoreProfileFallback(dir, layer, projectCwd);
	const idx = items.findIndex((it) => it.id === id);
	const existing = idx >= 0 ? items[idx] : undefined;
	if (!existing) return false;
	items[idx] = { ...existing, locked, updatedAt: updatedAt.slice(0, 10) };
	writeCoreProfileFallback(dir, layer === "project" ? 10 : 30, items);
	return true;
}

export function toggleLayer1LockFallback(dir: string, file: string, locked: boolean): void {
	if (!isSafeMemoryEntryFile(file))
		throw new MemoryFsError("INVALID_ARGS", `Unsupported Layer 1 memory file: ${file}`);
	assertNotSymlinkPath(dir, true);
	const path = join(dir, file);
	assertNotSymlinkPath(path, false);
	if (!existsSync(path)) throw new MemoryFsError("NOT_FOUND", `Memory file not found: ${file}`);
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(readFileSync(path, "utf8"));
	if (!m || m[1] === undefined || m[2] === undefined)
		throw new MemoryFsError("INVALID_ARGS", `Malformed memory file: ${file}`);
	const fmLines = m[1].split(/\r?\n/u).filter((l) => !/^locked\s*:/u.test(l.trim()));
	if (locked) fmLines.push("locked: true");
	atomicWriteTextFile(path, `---\n${fmLines.join("\n")}\n---\n${m[2]}`);
}

export function formatArchiveExcerpt(originalContent: string): string {
	const raw = String(originalContent ?? "");
	const fmMatch = /^---\r?\n([\s\S]*?)(?:\r?\n)?---(?:\r?\n|$)([\s\S]*)$/u.exec(raw);
	let name = "";
	let body = raw;
	if (fmMatch) {
		body = fmMatch[2] ?? "";
		const nameMatch = /^\s*name\s*:\s*(.+?)\s*$/imu.exec(fmMatch[1] ?? "");
		if (nameMatch?.[1]) {
			name = nameMatch[1]
				.replaceAll(/^['"]|['"]$/gu, "")
				.replaceAll(/\s+/g, " ")
				.trim();
		}
	}
	const cleanBody = body.replaceAll(/\s+/g, " ").trim();
	let combined = cleanBody;
	if (name && cleanBody) {
		combined = cleanBody.toLowerCase().startsWith(name.toLowerCase()) ? cleanBody : `${name} — ${cleanBody}`;
	} else if (name) {
		combined = name;
	}
	if (combined.length <= ARCHIVE_EXCERPT_MAX_CHARS) return combined;
	return `${combined.slice(0, ARCHIVE_EXCERPT_MAX_CHARS - 1).trimEnd()}…`;
}

export function readArchiveFallback(
	dir: string,
	layer: "global" | "project",
	projectCwd?: string,
	limit = 50,
): MemoryArchiveEntry[] {
	assertNotSymlinkPath(dir, true);
	const path = join(dir, ARCHIVE_FILE);
	assertNotSymlinkPath(path, false);
	if (!existsSync(path)) return [];
	const rows: MemoryArchiveEntry[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const p = JSON.parse(line) as Partial<MemoryArchiveEntry>;
			if (p?.v !== 1 || typeof p.archiveId !== "string" || typeof p.originalFile !== "string") continue;
			const originalContent = String(p.originalContent ?? "");
			const excerpt = formatArchiveExcerpt(originalContent);
			rows.push({
				v: 1,
				archiveId: p.archiveId,
				originalFile: p.originalFile,
				originalContent,
				...(excerpt ? { excerpt } : {}),
				...(p.entrySnapshot ? { entrySnapshot: p.entrySnapshot } : {}),
				replacedAt: String(p.replacedAt ?? ""),
				...(p.replacedBy ? { replacedBy: p.replacedBy } : {}),
				reason: String(p.reason ?? "archived"),
				...(p.undoGroupId ? { undoGroupId: p.undoGroupId } : {}),
				layer,
				...(layer === "project" && projectCwd ? { projectCwd } : {}),
			});
		} catch {
			// skip malformed archive row
		}
	}
	return rows.slice(-limit);
}

export function preflightArchiveFallback(
	dir: string,
	archiveId: string,
	pendingRemoved?: ReadonlySet<string>,
): { readonly originalFile: string; readonly originalContent: string; readonly skipWrite: boolean } {
	assertNotSymlinkPath(dir, true);
	const archivePath = join(dir, ARCHIVE_FILE);
	assertNotSymlinkPath(archivePath, false);
	if (!existsSync(archivePath)) throw new MemoryFsError("NOT_FOUND", `Archive not found: ${archiveId}`);
	let found: { originalFile?: string; originalContent?: string; contentSha256?: string } | undefined;
	for (const line of readFileSync(archivePath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const p = JSON.parse(line) as {
				archiveId?: string;
				originalFile?: string;
				originalContent?: string;
				contentSha256?: string;
			};
			if (p?.archiveId === archiveId) found = p;
		} catch {
			// skip malformed archive row
		}
	}
	if (!found?.originalFile || typeof found.originalContent !== "string")
		throw new MemoryFsError("NOT_FOUND", `Archive not found: ${archiveId}`);
	if (!isSafeMemoryEntryFile(found.originalFile))
		throw new MemoryFsError("INVALID_ARGS", `Unsafe archive file: ${found.originalFile}`);
	const targetPath = join(dir, found.originalFile);
	assertNotSymlinkPath(targetPath, false);
	if (existsSync(targetPath) && !pendingRemoved?.has(found.originalFile)) {
		const live = readFileSync(targetPath, "utf8");
		const expected = found.contentSha256 ?? sha256Hex(found.originalContent);
		if (hasLockedFrontmatter(live))
			throw new MemoryFsError("CONFLICT", `Locked file ${found.originalFile} cannot be overwritten`);
		if (sha256Hex(live) === expected)
			return { originalFile: found.originalFile, originalContent: found.originalContent, skipWrite: true };
		throw new MemoryFsError("CONFLICT", `File ${found.originalFile} was concurrently modified`);
	}
	return { originalFile: found.originalFile, originalContent: found.originalContent, skipWrite: false };
}

const CORE_ID_RE = /^cp_[0-9a-f]{8}$/u;
const CATEGORY_RE = /^[a-z0-9_-]{1,24}$/u;

export function validateCoreProfileInput(
	input: { id?: unknown; layer?: unknown; category?: unknown; text?: unknown; locked?: unknown },
	isUnsafe: (text: string) => boolean,
): { readonly layer: "global" | "project"; readonly category: string; readonly text: string } {
	if (input.layer !== "global" && input.layer !== "project")
		throw new MemoryFsError("INVALID_ARGS", "layer must be 'global' or 'project'");
	if (input.id !== undefined && !CORE_ID_RE.test(String(input.id)))
		throw new MemoryFsError("INVALID_ARGS", `Invalid core profile id: ${String(input.id)}`);
	if (input.locked !== undefined && typeof input.locked !== "boolean")
		throw new MemoryFsError("INVALID_ARGS", "locked must be a boolean");
	const category = String(input.category ?? "general")
		.trim()
		.toLowerCase();
	const text = String(input.text ?? "")
		.replaceAll(/\s+/g, " ")
		.trim();
	if (!CATEGORY_RE.test(category)) throw new MemoryFsError("INVALID_ARGS", `Invalid category: ${category}`);
	if (!text || text.length > 120)
		throw new MemoryFsError("INVALID_ARGS", "Core profile text must be 1..120 chars");
	if (isUnsafe(text)) throw new MemoryFsError("INVALID_ARGS", "Unsafe core profile content");
	return { layer: input.layer, category, text };
}
