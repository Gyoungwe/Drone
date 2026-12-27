import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFileSync } from "@gyoungwe/drone-contracts/atomic-write";

const ARCHIVE_EXCERPT_MAX_CHARS = 200;
const SAFE_ENTRY_FILE_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}\.md$/u;
const RESERVED_MEMORY_FILES = new Set(["core-profile.md", "memory.md"]);
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const CORE_ID_RE = /^cp_[0-9a-f]{8}$/u;
const CATEGORY_RE = /^[a-z0-9_-]{1,24}$/u;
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

/** NFC-normalized safe Layer 1 filename check with case-insensitive reserved-file guard. */
export function isSafeMemoryEntryFile(file: string): boolean {
	const normalized = file.normalize("NFC");
	return (
		SAFE_ENTRY_FILE_RE.test(normalized) &&
		!normalized.includes("..") &&
		!RESERVED_MEMORY_FILES.has(normalized.toLowerCase()) &&
		!WINDOWS_RESERVED_NAME_RE.test(normalized)
	);
}

export const hasLockedFrontmatter = (content: string): boolean => {
	const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
	return Boolean(m?.[1] && /^locked\s*:\s*true\s*$/mu.test(m[1]));
};

export function assertNotSymlinkPath(targetPath: string, expectDir: boolean): void {
	const info = lstatSync(targetPath, { throwIfNoEntry: false });
	if (info && (info.isSymbolicLink() || (expectDir ? !info.isDirectory() : !info.isFile()))) {
		throw new MemoryFsError("SYMLINK_REFUSED", `Refusing symlink or unsafe path: ${targetPath}`);
	}
}

export function writePrivateTextFile(filePath: string, content: string): void {
	assertNotSymlinkPath(dirname(filePath), true);
	assertNotSymlinkPath(filePath, false);
	atomicWriteFileSync(filePath, content, {
		mode: 0o600,
		dirMode: 0o700,
		beforeCommit: () => assertNotSymlinkPath(filePath, false),
	});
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
	const rawText = String(input.text ?? "");
	const text = rawText.replaceAll(/\s+/g, " ").trim();
	if (!CATEGORY_RE.test(category)) throw new MemoryFsError("INVALID_ARGS", `Invalid category: ${category}`);
	if (!text || text.length > 120)
		throw new MemoryFsError("INVALID_ARGS", "Core profile text must be 1..120 chars");
	if (isUnsafe(rawText) || isUnsafe(text))
		throw new MemoryFsError("INVALID_ARGS", "Unsafe core profile content");
	return { layer: input.layer, category, text };
}
