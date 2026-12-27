import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { redactSecrets } from "@gyoungwe/drone-contracts";
import type * as Nsh from "@gyoungwe/drone-contracts/nsh-protocol";
import { areSameProjectPathsSync } from "../project/project-path";
import { droneDir } from "../storage/drone-dir";
import {
	assertNotSymlinkPath,
	atomicWriteTextFile,
	enqueueFileWrite,
	hasLockedFrontmatter,
	isSafeMemoryEntryFile,
	MemoryFsError,
	preflightArchiveFallback,
	sha256Hex,
} from "./memory-fallback-fs";
import { resolveGlobalMemoryDir } from "./memory-global-dir";

export const MEMORY_ACTIVITY_FILE = "memory-activity.jsonl";
export const MAX_MEMORY_ACTIVITY_ENTRIES = 100;
export const MAX_MEMORY_ACTIVITY_BYTES = 512 * 1024;
const MAX_SUMMARY_CHARS = 160;
const MAX_LIST_ITEMS = 50;
const MAX_ID_CHARS = 128;
const UNSAFE_CONTROL_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL/C1 and invisible BiDi chars
	/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;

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
	readonly targetId?: string;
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
export interface UndoRowReport {
	readonly layer: "global" | "project" | "core_profile";
	readonly projectCwd?: string;
	readonly dir: string;
	readonly removedFiles: readonly string[];
	readonly restoredFiles: readonly string[];
}
export interface UndoMemoryActivityOptions {
	readonly agentDir: string;
	readonly activityId?: string;
	readonly undoGroupId?: string;
	readonly piCore?: UndoArchiveBridge;
	readonly resolveLayerDir?: (
		layer: "global" | "project" | "core_profile",
		projectCwd?: string,
	) => string | Promise<string>;
	readonly onRowUndone?: (info: UndoRowReport) => void;
}
export const memoryActivityLogPath = (agentDir: string) => join(droneDir(agentDir), MEMORY_ACTIVITY_FILE);
function rethrowActivityFs<T>(fn: () => T): T {
	try {
		return fn();
	} catch (err) {
		if (err instanceof MemoryFsError) throw new MemoryActivityError(err.code, err.message);
		throw err;
	}
}
const sanitizeSummary = (raw: string) =>
	redactSecrets(raw.replaceAll(UNSAFE_CONTROL_RE, "").replaceAll(/\s+/g, " ").trim())
		.slice(0, MAX_SUMMARY_CHARS)
		.trim() || "Memory updated";
function isStoredActivityRow(value: unknown): value is StoredActivityRow {
	const r = value as Partial<StoredActivityRow> | null;
	return Boolean(
		r?.v === 1 &&
			typeof r.activityId === "string" &&
			typeof r.createdAt === "string" &&
			typeof r.summary === "string" &&
			Array.isArray(r.affectedFiles) &&
			Array.isArray(r.archiveIds) &&
			Array.isArray(r.revisionIds),
	);
}
function readAllRows(filePath: string): StoredActivityRow[] {
	rethrowActivityFs(() => {
		assertNotSymlinkPath(dirname(filePath), true);
		assertNotSymlinkPath(filePath, false);
	});
	if (!existsSync(filePath)) return [];
	const rows: StoredActivityRow[] = [];
	for (const line of readFileSync(filePath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isStoredActivityRow(parsed)) rows.push(parsed);
		} catch {
			// skip malformed JSONL row
		}
	}
	return rows;
}
function trimRingBuffer(rows: StoredActivityRow[]): StoredActivityRow[] {
	const out = rows.slice(-MAX_MEMORY_ACTIVITY_ENTRIES);
	let totalBytes = out.reduce((sum, r) => sum + Buffer.byteLength(`${JSON.stringify(r)}\n`, "utf8"), 0);
	while (out.length > 0 && totalBytes > MAX_MEMORY_ACTIVITY_BYTES) {
		const dropped = out.shift();
		if (dropped) totalBytes -= Buffer.byteLength(`${JSON.stringify(dropped)}\n`, "utf8");
	}
	return out;
}
const defaultLayerDir = (agentDir: string, layer: "global" | "project" | "core_profile", cwd?: string) =>
	layer === "project" && cwd ? join(cwd, ".pi", "pi-core", "memory") : resolveGlobalMemoryDir({ agentDir });
function captureFileHashes(dir: string, files: readonly string[]): Record<string, string> | undefined {
	const hashes: Record<string, string> = {};
	for (const file of files) {
		if (!isSafeMemoryEntryFile(file)) continue;
		const full = join(dir, file);
		const st = lstatSync(full, { throwIfNoEntry: false });
		if (st && !st.isSymbolicLink() && st.isFile()) hashes[file] = sha256Hex(readFileSync(full, "utf8"));
	}
	return Object.keys(hashes).length > 0 ? hashes : undefined;
}
const trimCap = (v: unknown) =>
	String(v ?? "")
		.trim()
		.slice(0, MAX_ID_CHARS);
const capStrList = (items?: readonly string[]): string[] =>
	[...new Set((items ?? []).map(trimCap).filter(Boolean))].slice(0, MAX_LIST_ITEMS);
export function appendMemoryActivity(
	agentDir: string,
	input: AppendMemoryActivityInput,
): Promise<Nsh.MemoryActivityEntry> {
	const filePath = memoryActivityLogPath(agentDir);
	return enqueueFileWrite(filePath, () => {
		const projectCwd =
			input.projectCwd?.trim() && isAbsolute(input.projectCwd.trim()) ? input.projectCwd.trim() : undefined;
		const affectedFiles = capStrList(input.affectedFiles);
		const dir = input.memoryDir ?? defaultLayerDir(agentDir, input.layer, projectCwd);
		const fileHashes = captureFileHashes(dir, affectedFiles);
		const row: StoredActivityRow = {
			v: 1,
			activityId: input.activityId?.trim().slice(0, MAX_ID_CHARS) || `act_${randomUUID()}`,
			...(input.undoGroupId?.trim() ? { undoGroupId: input.undoGroupId.trim().slice(0, MAX_ID_CHARS) } : {}),
			createdAt: input.createdAt ?? new Date().toISOString(),
			...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim().slice(0, MAX_ID_CHARS) } : {}),
			...(projectCwd ? { projectCwd } : {}),
			layer: input.layer,
			riskTier: input.riskTier,
			origin: input.origin,
			action: input.action,
			summary: sanitizeSummary(input.summary),
			...(input.targetId?.trim() ? { targetId: input.targetId.trim().slice(0, MAX_ID_CHARS) } : {}),
			affectedFiles,
			archiveIds: capStrList(input.archiveIds),
			revisionIds: (input.revisionIds ?? []).filter((n) => Number.isFinite(n)).slice(0, MAX_LIST_ITEMS),
			reversible: input.reversible !== false,
			...(fileHashes ? { fileHashes } : {}),
		};
		if (Buffer.byteLength(`${JSON.stringify(row)}\n`, "utf8") > MAX_MEMORY_ACTIVITY_BYTES)
			throw new MemoryActivityError("INVALID_ARGS", "Activity row exceeds 512 KiB limit");
		const next = trimRingBuffer([...readAllRows(filePath), row]);
		rethrowActivityFs(() =>
			atomicWriteTextFile(filePath, `${next.map((r) => JSON.stringify(r)).join("\n")}\n`),
		);
		const { fileHashes: _h, ...pub } = row;
		return pub;
	});
}
export function listMemoryActivity(
	agentDir: string,
	filter?: Nsh.ListMemoryActivityInput,
): Nsh.MemoryActivityEntry[] {
	const rows = readAllRows(memoryActivityLogPath(agentDir));
	const [sessionId, projectCwd] = [filter?.sessionId?.trim(), filter?.projectCwd?.trim()];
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
	return rethrowActivityFs(() => {
		const plan = preflightArchiveFallback(dir, archiveId);
		if (!plan.skipWrite) atomicWriteTextFile(join(dir, plan.originalFile), plan.originalContent);
		return plan.originalFile;
	});
}
function preflightCheckRemovals(dir: string, row: StoredActivityRow): string[] {
	if (row.action === "archive" || row.action === "demote_core") return [];
	rethrowActivityFs(() => assertNotSymlinkPath(dir, true));
	const toRemove: string[] = [];
	for (const file of row.affectedFiles) {
		if (!isSafeMemoryEntryFile(file)) continue;
		const full = join(dir, file);
		rethrowActivityFs(() => assertNotSymlinkPath(full, false));
		if (!existsSync(full)) continue;
		const live = readFileSync(full, "utf8");
		const recordedHash = row.fileHashes?.[file];
		if (hasLockedFrontmatter(live))
			throw new MemoryActivityError("CONFLICT", `Locked memory file ${file} cannot be undone`);
		if (!recordedHash || sha256Hex(live) !== recordedHash)
			throw new MemoryActivityError("CONFLICT", `Memory file ${file} was modified after ${row.activityId}`);
		toRemove.push(file);
	}
	return toRemove;
}
interface UndoRowPlan {
	readonly row: StoredActivityRow;
	readonly dir: string;
	readonly toRemove: readonly string[];
	readonly fallbackArchives?: readonly ReturnType<typeof preflightArchiveFallback>[];
}
async function buildUndoPlan(
	row: StoredActivityRow,
	resolveDir: NonNullable<UndoMemoryActivityOptions["resolveLayerDir"]>,
	options: UndoMemoryActivityOptions,
	targetGroup?: string,
): Promise<UndoRowPlan> {
	const dir = await resolveDir(row.layer, row.projectCwd);
	const toRemove = preflightCheckRemovals(dir, row);
	const useFb =
		!(targetGroup && row.archiveIds.length > 0 && options.piCore?.restoreArchiveGroup) &&
		!options.piCore?.restoreArchiveEntry;
	return {
		row,
		dir,
		toRemove,
		fallbackArchives: useFb
			? row.archiveIds.map((aid) =>
					rethrowActivityFs(() => preflightArchiveFallback(dir, aid, new Set(toRemove))),
				)
			: undefined,
	};
}
function executeUndoPlan(plan: UndoRowPlan, options: UndoMemoryActivityOptions, targetGroup?: string) {
	const { row, dir, toRemove, fallbackArchives } = plan;
	const [rowRemoved, rowRestored] = [[] as string[], [] as string[]];
	for (const file of toRemove) {
		rmSync(join(dir, file), { force: true });
		rowRemoved.push(file);
	}
	if (targetGroup && row.archiveIds.length > 0 && options.piCore?.restoreArchiveGroup)
		rowRestored.push(...options.piCore.restoreArchiveGroup(dir, targetGroup, "user").restoredFiles);
	else if (options.piCore?.restoreArchiveEntry)
		for (const aid of row.archiveIds)
			rowRestored.push(options.piCore.restoreArchiveEntry(dir, aid, "user").file);
	else
		for (const p of fallbackArchives ?? []) {
			if (!p.skipWrite)
				rethrowActivityFs(() => atomicWriteTextFile(join(dir, p.originalFile), p.originalContent));
			rowRestored.push(p.originalFile);
		}
	options.onRowUndone?.({
		layer: row.layer,
		...(row.projectCwd ? { projectCwd: row.projectCwd } : {}),
		dir,
		removedFiles: rowRemoved,
		restoredFiles: rowRestored,
	});
	return { rowRemoved, rowRestored };
}
export function undoMemoryActivity(
	options: UndoMemoryActivityOptions,
): Promise<Nsh.UndoMemoryActivityResult> {
	const filePath = memoryActivityLogPath(options.agentDir);
	const [targetId, targetGroup] = [options.activityId?.trim(), options.undoGroupId?.trim()];
	if (!targetId && !targetGroup)
		return Promise.reject(new MemoryActivityError("INVALID_ARGS", "activityId or undoGroupId is required"));
	return enqueueFileWrite(filePath, async () => {
		const rows = readAllRows(filePath);
		const matched = rows.filter((r) =>
			targetGroup ? r.undoGroupId === targetGroup : r.activityId === targetId,
		);
		if (matched.length === 0) throw new MemoryActivityError("NOT_FOUND", "Activity entry not found");
		const pending = matched.filter((r) => !r.undoneAt);
		if (pending.length === 0) return { undone: true, restoredFiles: [], removedFiles: [] };
		for (const row of pending)
			if (!row.reversible)
				throw new MemoryActivityError("NOT_REVERSIBLE", `Not reversible: ${row.activityId}`);
		const resolveDir = options.resolveLayerDir ?? ((l, cwd) => defaultLayerDir(options.agentDir, l, cwd));
		const plans = await Promise.all(
			pending.map((row) => buildUndoPlan(row, resolveDir, options, targetGroup)),
		);
		const [restoredFiles, removedFiles] = [[] as string[], [] as string[]];
		for (const plan of plans) {
			const done = executeUndoPlan(plan, options, targetGroup);
			removedFiles.push(...done.rowRemoved);
			restoredFiles.push(...done.rowRestored);
		}
		const [now, undoneIds] = [new Date().toISOString(), new Set(pending.map((r) => r.activityId))];
		const nextText = `${rows.map((r) => JSON.stringify(undoneIds.has(r.activityId) ? { ...r, undoneAt: now } : r)).join("\n")}\n`;
		rethrowActivityFs(() => atomicWriteTextFile(filePath, nextText));
		return {
			undone: true,
			restoredFiles: [...new Set(restoredFiles)],
			removedFiles: [...new Set(removedFiles)],
		};
	});
}
