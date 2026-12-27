import { createHash, randomUUID } from "node:crypto";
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
import { dirname, isAbsolute, join } from "node:path";
import { redactSecrets } from "@gyoungwe/drone-contracts";
import type * as Nsh from "@gyoungwe/drone-contracts/nsh-protocol";
import { areSameProjectPathsSync } from "../project/project-path";
import { droneDir } from "../storage/drone-dir";
import { resolveGlobalMemoryDir } from "./memory-global-dir";

export const MEMORY_ACTIVITY_FILE = "memory-activity.jsonl";
export const MAX_MEMORY_ACTIVITY_ENTRIES = 100;
export const MAX_MEMORY_ACTIVITY_BYTES = 512 * 1024;
const ARCHIVE_FILE = ".archive.jsonl";
const MAX_SUMMARY_CHARS = 160;
const UNSAFE_CONTROL_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL/C1 and invisible BiDi chars
	/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;
const SAFE_ENTRY_FILE_RE = /^[A-Za-z0-9._-]+\.md$/;
const writeQueues = new Map<string, Promise<unknown>>();

export type MemoryActivityErrorCode =
	| "NOT_FOUND"
	| "CONFLICT"
	| "NOT_REVERSIBLE"
	| "SYMLINK_REFUSED"
	| "INVALID_ARGS";

export class MemoryActivityError extends Error {
	constructor(
		readonly code: MemoryActivityErrorCode,
		message: string,
	) {
		super(message);
		this.name = "MemoryActivityError";
	}
}

interface StoredActivityRow extends Nsh.MemoryActivityEntry {
	readonly fileHashes?: Record<string, string>;
}

export interface AppendMemoryActivityInput {
	readonly activityId?: string;
	readonly undoGroupId?: string;
	readonly createdAt?: string;
	readonly sessionId?: string;
	readonly projectCwd?: string;
	readonly layer: "global" | "project" | "core_profile";
	readonly riskTier: Nsh.MemoryRiskTier;
	readonly origin: Nsh.MemoryActivityOrigin;
	readonly action: Nsh.MemoryActivityAction;
	readonly summary: string;
	readonly affectedFiles?: readonly string[];
	readonly archiveIds?: readonly string[];
	readonly revisionIds?: readonly number[];
	readonly reversible?: boolean;
	readonly memoryDir?: string;
}

export interface UndoArchiveBridge {
	restoreArchiveEntry?(
		dir: string,
		archiveId: string,
		actor?: string,
	): { readonly file: string; readonly alreadyPresent?: boolean };
	restoreArchiveGroup?(
		dir: string,
		undoGroupId: string,
		actor?: string,
	): { readonly restoredFiles: readonly string[] };
}

export interface UndoMemoryActivityOptions {
	readonly agentDir: string;
	readonly activityId?: string;
	readonly undoGroupId?: string;
	readonly piCore?: UndoArchiveBridge;
	readonly resolveLayerDir?: (layer: "global" | "project" | "core_profile", projectCwd?: string) => string;
}

export const memoryActivityLogPath = (agentDir: string): string =>
	join(droneDir(agentDir), MEMORY_ACTIVITY_FILE);
const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function sanitizeSummary(raw: string): string {
	const cleaned = raw.replaceAll(UNSAFE_CONTROL_RE, "").replaceAll(/\s+/g, " ").trim();
	return redactSecrets(cleaned).slice(0, MAX_SUMMARY_CHARS).trim() || "Memory updated";
}

function assertNotSymlink(targetPath: string, expectDir: boolean): void {
	const info = lstatSync(targetPath, { throwIfNoEntry: false });
	if (info && (info.isSymbolicLink() || (expectDir ? !info.isDirectory() : !info.isFile()))) {
		throw new MemoryActivityError("SYMLINK_REFUSED", `Refusing unsafe path: ${targetPath}`);
	}
}

function atomicWriteText(filePath: string, content: string): void {
	const dir = dirname(filePath);
	assertNotSymlink(dir, true);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertNotSymlink(filePath, false);
	const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
	if (process.platform !== "win32") chmodSync(tmp, 0o600);
	renameSync(tmp, filePath);
	if (process.platform !== "win32") chmodSync(filePath, 0o600);
}

function isStoredActivityRow(value: unknown): value is StoredActivityRow {
	const row = value as Partial<StoredActivityRow> | null;
	return Boolean(
		row?.v === 1 &&
			typeof row.activityId === "string" &&
			typeof row.createdAt === "string" &&
			typeof row.summary === "string" &&
			Array.isArray(row.affectedFiles) &&
			Array.isArray(row.archiveIds) &&
			Array.isArray(row.revisionIds),
	);
}

function readAllRows(filePath: string): StoredActivityRow[] {
	assertNotSymlink(dirname(filePath), true);
	assertNotSymlink(filePath, false);
	if (!existsSync(filePath)) return [];
	const rows: StoredActivityRow[] = [];
	for (const line of readFileSync(filePath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isStoredActivityRow(parsed)) rows.push(parsed);
		} catch {
			// Skip malformed JSONL line.
		}
	}
	return rows;
}
function trimRingBuffer(rows: StoredActivityRow[]): StoredActivityRow[] {
	const out = rows.slice(-MAX_MEMORY_ACTIVITY_ENTRIES);
	let totalBytes = out.reduce((sum, r) => sum + Buffer.byteLength(`${JSON.stringify(r)}\n`, "utf8"), 0);
	while (out.length > 1 && totalBytes > MAX_MEMORY_ACTIVITY_BYTES) {
		const dropped = out.shift();
		if (dropped) totalBytes -= Buffer.byteLength(`${JSON.stringify(dropped)}\n`, "utf8");
	}
	return out;
}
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

const defaultLayerDir = (
	agentDir: string,
	layer: "global" | "project" | "core_profile",
	cwd?: string,
): string =>
	layer === "project" && cwd ? join(cwd, ".pi", "pi-core", "memory") : resolveGlobalMemoryDir({ agentDir });

function captureFileHashes(dir: string, files: readonly string[]): Record<string, string> | undefined {
	const hashes: Record<string, string> = {};
	for (const file of files) {
		if (!SAFE_ENTRY_FILE_RE.test(file) || file === "core-profile.md") continue;
		const full = join(dir, file);
		const st = lstatSync(full, { throwIfNoEntry: false });
		if (st && !st.isSymbolicLink() && st.isFile()) hashes[file] = sha256Hex(readFileSync(full, "utf8"));
	}
	return Object.keys(hashes).length > 0 ? hashes : undefined;
}

export function appendMemoryActivity(
	agentDir: string,
	input: AppendMemoryActivityInput,
): Promise<Nsh.MemoryActivityEntry> {
	const filePath = memoryActivityLogPath(agentDir);
	return enqueue(filePath, () => {
		const projectCwd =
			input.projectCwd?.trim() && isAbsolute(input.projectCwd.trim()) ? input.projectCwd.trim() : undefined;
		const affectedFiles = [...new Set((input.affectedFiles ?? []).filter(Boolean))];
		const dir = input.memoryDir ?? defaultLayerDir(agentDir, input.layer, projectCwd);
		const fileHashes = captureFileHashes(dir, affectedFiles);
		const row: StoredActivityRow = {
			v: 1,
			activityId: input.activityId?.trim() || `act_${randomUUID()}`,
			...(input.undoGroupId?.trim() ? { undoGroupId: input.undoGroupId.trim() } : {}),
			createdAt: input.createdAt ?? new Date().toISOString(),
			...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim() } : {}),
			...(projectCwd ? { projectCwd } : {}),
			layer: input.layer,
			riskTier: input.riskTier,
			origin: input.origin,
			action: input.action,
			summary: sanitizeSummary(input.summary),
			affectedFiles,
			archiveIds: [...new Set((input.archiveIds ?? []).filter(Boolean))],
			revisionIds: [...(input.revisionIds ?? [])],
			reversible: input.reversible !== false,
			...(fileHashes ? { fileHashes } : {}),
		};
		const next = trimRingBuffer([...readAllRows(filePath), row]);
		atomicWriteText(filePath, `${next.map((r) => JSON.stringify(r)).join("\n")}\n`);
		const { fileHashes: _h, ...pub } = row;
		return pub;
	});
}

export function listMemoryActivity(
	agentDir: string,
	filter?: Nsh.ListMemoryActivityInput,
): Nsh.MemoryActivityEntry[] {
	const rows = readAllRows(memoryActivityLogPath(agentDir));
	const sessionId = filter?.sessionId?.trim();
	const projectCwd = filter?.projectCwd?.trim();
	const filtered = rows.filter((row) => {
		if (sessionId && row.sessionId !== sessionId) return false;
		if (projectCwd) {
			if (row.projectCwd) return areSameProjectPathsSync(row.projectCwd, projectCwd);
			return row.layer === "global" || row.layer === "core_profile";
		}
		return true;
	});
	const limit =
		typeof filter?.limit === "number" && Number.isFinite(filter.limit) && filter.limit > 0
			? Math.min(Math.floor(filter.limit), MAX_MEMORY_ACTIVITY_ENTRIES)
			: 50;
	return filtered
		.reverse()
		.slice(0, limit)
		.map(({ fileHashes: _h, ...pub }) => pub);
}

export function restoreArchiveFileFallback(dir: string, archiveId: string): string {
	const archivePath = join(dir, ARCHIVE_FILE);
	assertNotSymlink(archivePath, false);
	if (!existsSync(archivePath)) throw new MemoryActivityError("NOT_FOUND", `Archive not found: ${archiveId}`);
	let found: { originalFile?: string; originalContent?: string; contentSha256?: string } | undefined;
	for (const line of readFileSync(archivePath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as {
				archiveId?: string;
				originalFile?: string;
				originalContent?: string;
				contentSha256?: string;
			};
			if (parsed?.archiveId === archiveId) found = parsed;
		} catch {
			// Skip malformed JSONL line.
		}
	}
	if (!found?.originalFile || typeof found.originalContent !== "string") {
		throw new MemoryActivityError("NOT_FOUND", `Archive not found: ${archiveId}`);
	}
	if (!SAFE_ENTRY_FILE_RE.test(found.originalFile)) {
		throw new MemoryActivityError("INVALID_ARGS", `Unsafe archive file: ${found.originalFile}`);
	}
	const targetPath = join(dir, found.originalFile);
	assertNotSymlink(targetPath, false);
	if (existsSync(targetPath)) {
		const expected = found.contentSha256 ?? sha256Hex(found.originalContent);
		if (sha256Hex(readFileSync(targetPath, "utf8")) === expected) return found.originalFile;
		throw new MemoryActivityError("CONFLICT", `File ${found.originalFile} was concurrently modified`);
	}
	atomicWriteText(targetPath, found.originalContent);
	return found.originalFile;
}

function preflightCheckRemovals(dir: string, row: StoredActivityRow): string[] {
	if (row.action === "archive" || row.action === "demote_core") return [];
	const toRemove: string[] = [];
	for (const file of row.affectedFiles) {
		if (!SAFE_ENTRY_FILE_RE.test(file) || file === "core-profile.md") continue;
		const full = join(dir, file);
		assertNotSymlink(full, false);
		if (!existsSync(full)) continue;
		const recordedHash = row.fileHashes?.[file];
		if (recordedHash && sha256Hex(readFileSync(full, "utf8")) !== recordedHash) {
			throw new MemoryActivityError("CONFLICT", `Memory file ${file} was modified after ${row.activityId}`);
		}
		toRemove.push(file);
	}
	return toRemove;
}

export function undoMemoryActivity(
	options: UndoMemoryActivityOptions,
): Promise<Nsh.UndoMemoryActivityResult> {
	const filePath = memoryActivityLogPath(options.agentDir);
	const targetId = options.activityId?.trim();
	const targetGroup = options.undoGroupId?.trim();
	if (!targetId && !targetGroup) {
		return Promise.reject(new MemoryActivityError("INVALID_ARGS", "activityId or undoGroupId is required"));
	}
	return enqueue(filePath, () => {
		const rows = readAllRows(filePath);
		const matched = rows.filter((r) =>
			targetGroup ? r.undoGroupId === targetGroup : r.activityId === targetId,
		);
		if (matched.length === 0) throw new MemoryActivityError("NOT_FOUND", "Activity entry not found");
		const pending = matched.filter((r) => !r.undoneAt);
		if (pending.length === 0) return { undone: true, restoredFiles: [], removedFiles: [] };
		for (const row of pending) {
			if (!row.reversible)
				throw new MemoryActivityError("NOT_REVERSIBLE", `Not reversible: ${row.activityId}`);
		}
		const resolveDir = options.resolveLayerDir ?? ((l, cwd) => defaultLayerDir(options.agentDir, l, cwd));
		const restoredFiles: string[] = [];
		const removedFiles: string[] = [];
		for (const row of pending) {
			const dir = resolveDir(row.layer, row.projectCwd);
			for (const file of preflightCheckRemovals(dir, row)) {
				rmSync(join(dir, file), { force: true });
				removedFiles.push(file);
			}
			if (targetGroup && row.archiveIds.length > 0 && options.piCore?.restoreArchiveGroup) {
				restoredFiles.push(...options.piCore.restoreArchiveGroup(dir, targetGroup, "user").restoredFiles);
			} else {
				for (const aid of row.archiveIds) {
					const f = options.piCore?.restoreArchiveEntry
						? options.piCore.restoreArchiveEntry(dir, aid, "user").file
						: restoreArchiveFileFallback(dir, aid);
					restoredFiles.push(f);
				}
			}
		}
		const now = new Date().toISOString();
		const undoneIds = new Set(pending.map((r) => r.activityId));
		const updated = rows.map((r) => (undoneIds.has(r.activityId) ? { ...r, undoneAt: now } : r));
		atomicWriteText(filePath, `${updated.map((r) => JSON.stringify(r)).join("\n")}\n`);
		return {
			undone: true,
			restoredFiles: [...new Set(restoredFiles)],
			removedFiles: [...new Set(removedFiles)],
		};
	});
}
