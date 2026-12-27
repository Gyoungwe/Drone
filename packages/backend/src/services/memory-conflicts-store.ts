import { randomBytes, randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { redactSecrets } from "@gyoungwe/drone-contracts";
import type {
	CoreProfileItem,
	MemoryArchiveEntry,
	MemoryConflictDecision,
	MemoryConflictItem,
	MemoryPolicySettings,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { areSameProjectPathsSync } from "../project/project-path";
import { droneDir } from "../storage/drone-dir";

export const MEMORY_CONFLICTS_FILE = "memory-conflicts.json";
export const MEMORY_POLICY_FILE = "memory-policy.json";
const MAX_STORED_CONFLICTS = 200;
const MAX_TEXT_CHARS = 1000;
const UNSAFE_CONTROL_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL/C1 and invisible BiDi chars
	/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;
const writeQueues = new Map<string, Promise<unknown>>();

export type MemoryConflictErrorCode = "NOT_FOUND" | "ALREADY_RESOLVED" | "SYMLINK_REFUSED" | "INVALID_ARGS";

export class MemoryConflictError extends Error {
	constructor(
		readonly code: MemoryConflictErrorCode,
		message: string,
	) {
		super(message);
		this.name = "MemoryConflictError";
	}
}

export interface AddMemoryConflictInput {
	readonly conflictId?: string;
	readonly createdAt?: string;
	readonly layer: "global" | "project" | "core_profile";
	readonly projectCwd?: string;
	readonly reason: string;
	readonly existingId?: string;
	readonly existingFile?: string;
	readonly existingText: string;
	readonly existingLocked: boolean;
	readonly candidateText: string;
	readonly candidateOrigin: string;
	readonly candidateMeta?: Record<string, unknown>;
}

interface ConflictsFileShape {
	readonly v: 1;
	readonly items: MemoryConflictItem[];
}

export function memoryConflictsPath(agentDir: string): string {
	return join(droneDir(agentDir), MEMORY_CONFLICTS_FILE);
}

function cleanText(raw: string): string {
	return redactSecrets(raw.replaceAll(UNSAFE_CONTROL_RE, "").trim()).slice(0, MAX_TEXT_CHARS);
}

function assertNotSymlink(targetPath: string, expectDir: boolean): void {
	const info = lstatSync(targetPath, { throwIfNoEntry: false });
	if (info && (info.isSymbolicLink() || (expectDir ? !info.isDirectory() : !info.isFile()))) {
		throw new MemoryConflictError("SYMLINK_REFUSED", `Refusing unsafe path: ${targetPath}`);
	}
}

function readAllConflicts(filePath: string): MemoryConflictItem[] {
	assertNotSymlink(dirname(filePath), true);
	assertNotSymlink(filePath, false);
	if (!existsSync(filePath)) return [];
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ConflictsFileShape>;
		if (parsed?.v === 1 && Array.isArray(parsed.items)) {
			return parsed.items.filter(
				(i): i is MemoryConflictItem =>
					Boolean(i) && typeof i.conflictId === "string" && typeof i.candidateText === "string",
			);
		}
	} catch {
		return [];
	}
	return [];
}
const atomicWriteConflicts = (filePath: string, items: readonly MemoryConflictItem[]) =>
	atomicWriteTextFile(filePath, `${JSON.stringify({ v: 1, items: [...items] }, null, 2)}\n`);
function enqueue<T>(key: string, task: () => T | Promise<T>): Promise<T> {
	const next = (writeQueues.get(key) ?? Promise.resolve()).then(task);
	const tracked = next
		.catch(() => undefined)
		.finally(() => {
			if (writeQueues.get(key) === tracked) writeQueues.delete(key);
		});
	writeQueues.set(key, tracked);
	return next;
}

function capConflicts(items: MemoryConflictItem[]): MemoryConflictItem[] {
	if (items.length <= MAX_STORED_CONFLICTS) return items;
	const unresolved = items.filter((item) => !item.resolvedAt);
	const resolved = items.filter((item) => Boolean(item.resolvedAt));
	const keepResolved = Math.max(0, MAX_STORED_CONFLICTS - unresolved.length);
	return [...resolved.slice(-keepResolved), ...unresolved].slice(-MAX_STORED_CONFLICTS);
}

export function listMemoryConflicts(
	agentDir: string,
	filter?: { readonly projectCwd?: string; readonly includeResolved?: boolean },
): MemoryConflictItem[] {
	const items = readAllConflicts(memoryConflictsPath(agentDir));
	const projectCwd = filter?.projectCwd?.trim();
	return items.filter((item) => {
		if (!filter?.includeResolved && item.resolvedAt) return false;
		if (projectCwd) {
			if (item.projectCwd) return areSameProjectPathsSync(item.projectCwd, projectCwd);
			return item.layer === "global" || item.layer === "core_profile";
		}
		return true;
	});
}

export function addMemoryConflict(
	agentDir: string,
	input: AddMemoryConflictInput,
): Promise<MemoryConflictItem> {
	const filePath = memoryConflictsPath(agentDir);
	return enqueue(filePath, () => {
		const items = readAllConflicts(filePath);
		const projectCwd =
			input.projectCwd?.trim() && isAbsolute(input.projectCwd.trim()) ? input.projectCwd.trim() : undefined;
		const existingText = cleanText(input.existingText);
		const candidateText = cleanText(input.candidateText);
		const reason = cleanText(input.reason) || "conflict";
		const duplicate = items.find(
			(item) =>
				!item.resolvedAt &&
				item.layer === input.layer &&
				(item.projectCwd ?? "") === (projectCwd ?? "") &&
				(item.existingId ?? item.existingFile ?? "") === (input.existingId ?? input.existingFile ?? "") &&
				item.candidateText === candidateText,
		);
		if (duplicate) return duplicate;

		const created: MemoryConflictItem = {
			conflictId: input.conflictId?.trim() || `cnf_${randomUUID()}`,
			createdAt: input.createdAt ?? new Date().toISOString(),
			layer: input.layer,
			...(projectCwd ? { projectCwd } : {}),
			reason,
			...(input.existingId ? { existingId: input.existingId } : {}),
			...(input.existingFile ? { existingFile: input.existingFile } : {}),
			existingText,
			existingLocked: input.existingLocked === true,
			candidateText,
			candidateOrigin: input.candidateOrigin.trim() || "auto_chat",
			...(input.candidateMeta ? { candidateMeta: input.candidateMeta } : {}),
		};
		atomicWriteConflicts(filePath, capConflicts([...items, created]));
		return created;
	});
}

export function resolveMemoryConflict(
	agentDir: string,
	conflictId: string,
	decision: MemoryConflictDecision,
	onApply?: (conflict: MemoryConflictItem, decision: MemoryConflictDecision) => Promise<void> | void,
): Promise<{ readonly resolved: true; readonly conflict: MemoryConflictItem }> {
	if (decision !== "keep_existing" && decision !== "adopt_new" && decision !== "keep_both") {
		return Promise.reject(new MemoryConflictError("INVALID_ARGS", `Invalid conflict decision: ${decision}`));
	}
	const filePath = memoryConflictsPath(agentDir);
	return enqueue(filePath, async () => {
		const items = readAllConflicts(filePath);
		const idx = items.findIndex((item) => item.conflictId === conflictId);
		if (idx < 0) {
			throw new MemoryConflictError("NOT_FOUND", `Memory conflict not found: ${conflictId}`);
		}
		const target = items[idx];
		if (!target) {
			throw new MemoryConflictError("NOT_FOUND", `Memory conflict not found: ${conflictId}`);
		}
		if (target.resolvedAt) {
			if (target.decision === decision) return { resolved: true, conflict: target };
			throw new MemoryConflictError("ALREADY_RESOLVED", `Memory conflict ${conflictId} is already resolved`);
		}
		await onApply?.(target, decision);
		const resolved: MemoryConflictItem = {
			...target,
			resolvedAt: new Date().toISOString(),
			decision,
		};
		const next = items.slice();
		next[idx] = resolved;
		atomicWriteConflicts(filePath, next);
		return { resolved: true, conflict: resolved };
	});
}

export function readMemoryPolicy(agentDir: string): MemoryPolicySettings {
	const file = join(droneDir(agentDir), MEMORY_POLICY_FILE);
	const st = lstatSync(file, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return { mode: "auto_reversible" };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as { mode?: unknown };
		if (parsed?.mode === "strict_approval") return { mode: "strict_approval" };
	} catch {
		// Fall back to default policy.
	}
	return { mode: "auto_reversible" };
}

export function writeMemoryPolicy(agentDir: string, input: MemoryPolicySettings): MemoryPolicySettings {
	if (input?.mode !== "auto_reversible" && input?.mode !== "strict_approval") {
		throw new MemoryConflictError("INVALID_ARGS", `Invalid memory policy mode: ${String(input?.mode)}`);
	}
	const next: MemoryPolicySettings = { mode: input.mode };
	atomicWriteTextFile(join(droneDir(agentDir), MEMORY_POLICY_FILE), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

const CORE_LINE_RE =
	/^-\s+\[id:(cp_[0-9a-f]{8})\]\s+\[locked:(true|false)\]\s+\[cat:([a-z0-9_-]{1,24})\]\s+\[src:([a-z_]+)\]\s+\[at:(\d{4}-\d{2}-\d{2})\]\s+(.+)$/u;

function atomicWriteTextFile(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	assertNotSymlink(filePath, false);
	const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
	if (process.platform !== "win32") chmodSync(tmp, 0o600);
	renameSync(tmp, filePath);
	if (process.platform !== "win32") chmodSync(filePath, 0o600);
}

export function readCoreProfileFallback(
	dir: string,
	layer: "global" | "project",
	projectCwd?: string,
): CoreProfileItem[] {
	const path = join(dir, "core-profile.md");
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

export const nextCoreProfileId = (): string => `cp_${randomBytes(4).toString("hex")}`;

export function toggleLayer1LockFallback(dir: string, file: string, locked: boolean): void {
	const path = join(dir, file);
	if (!existsSync(path)) throw new MemoryConflictError("NOT_FOUND", `Memory file not found: ${file}`);
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(readFileSync(path, "utf8"));
	if (!m || m[1] === undefined || m[2] === undefined) {
		throw new MemoryConflictError("INVALID_ARGS", `Malformed memory file: ${file}`);
	}
	const fmLines = m[1].split(/\r?\n/u).filter((l) => !/^locked\s*:/u.test(l.trim()));
	if (locked) fmLines.push("locked: true");
	atomicWriteTextFile(path, `---\n${fmLines.join("\n")}\n---\n${m[2]}`);
}

export function readArchiveFallback(
	dir: string,
	layer: "global" | "project",
	projectCwd?: string,
	limit = 50,
): MemoryArchiveEntry[] {
	const path = join(dir, ".archive.jsonl");
	if (!existsSync(path)) return [];
	const rows: MemoryArchiveEntry[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const p = JSON.parse(line) as Partial<MemoryArchiveEntry>;
			if (p?.v === 1 && typeof p.archiveId === "string" && typeof p.originalFile === "string") {
				rows.push({
					v: 1,
					archiveId: p.archiveId,
					originalFile: p.originalFile,
					originalContent: String(p.originalContent ?? ""),
					...(p.entrySnapshot ? { entrySnapshot: p.entrySnapshot } : {}),
					replacedAt: String(p.replacedAt ?? ""),
					...(p.replacedBy ? { replacedBy: p.replacedBy } : {}),
					reason: String(p.reason ?? "archived"),
					...(p.undoGroupId ? { undoGroupId: p.undoGroupId } : {}),
					layer,
					...(layer === "project" && projectCwd ? { projectCwd } : {}),
				});
			}
		} catch {
			// Skip malformed line.
		}
	}
	return rows.slice(-limit);
}
