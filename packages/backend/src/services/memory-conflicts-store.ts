import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { redactSecrets } from "@gyoungwe/drone-contracts";
import type {
	MemoryConflictDecision,
	MemoryConflictItem,
	MemoryPolicySettings,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { areSameProjectPathsSync } from "../project/project-path";
import { droneDir } from "../storage/drone-dir";
import { assertNotSymlinkPath, atomicWriteTextFile, MemoryFsError } from "./memory-fallback-fs";

export {
	atomicWriteTextFile,
	nextCoreProfileId,
	readArchiveFallback,
	readCoreProfileFallback,
	toggleCoreProfileLockFallback,
	toggleLayer1LockFallback,
	writeCoreProfileFallback,
} from "./memory-fallback-fs";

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

export const memoryConflictsPath = (agentDir: string): string =>
	join(droneDir(agentDir), MEMORY_CONFLICTS_FILE);

function cleanText(raw: string): string {
	return redactSecrets(raw.replaceAll(UNSAFE_CONTROL_RE, "").trim()).slice(0, MAX_TEXT_CHARS);
}

function sanitizeMeta(raw?: Record<string, unknown>): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, unknown> = {};
	let count = 0;
	for (const [k, v] of Object.entries(raw)) {
		if (count >= 16 || k === "__proto__" || k === "constructor" || k === "prototype") continue;
		if (typeof v === "string") out[k] = cleanText(v).slice(0, 200);
		else if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean") out[k] = v;
		else continue;
		count += 1;
	}
	return count > 0 ? out : undefined;
}

const sameOptionalProject = (a?: string, b?: string): boolean =>
	!a && !b ? true : Boolean(a && b && areSameProjectPathsSync(a, b));

function rethrowConflictFs<T>(fn: () => T): T {
	try {
		return fn();
	} catch (err) {
		if (err instanceof MemoryFsError && err.code !== "CONFLICT")
			throw new MemoryConflictError(err.code, err.message);
		throw err;
	}
}

function readAllConflicts(filePath: string): MemoryConflictItem[] {
	rethrowConflictFs(() => {
		assertNotSymlinkPath(dirname(filePath), true);
		assertNotSymlinkPath(filePath, false);
	});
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
	rethrowConflictFs(() =>
		atomicWriteTextFile(filePath, `${JSON.stringify({ v: 1, items: [...items] }, null, 2)}\n`),
	);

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
				sameOptionalProject(item.projectCwd, projectCwd) &&
				(item.existingId ?? item.existingFile ?? "") === (input.existingId ?? input.existingFile ?? "") &&
				item.candidateText === candidateText,
		);
		if (duplicate) return duplicate;
		const safeMeta = sanitizeMeta(input.candidateMeta);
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
			...(safeMeta ? { candidateMeta: safeMeta } : {}),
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
	if (decision !== "keep_existing" && decision !== "adopt_new" && decision !== "keep_both")
		return Promise.reject(new MemoryConflictError("INVALID_ARGS", `Invalid conflict decision: ${decision}`));
	const filePath = memoryConflictsPath(agentDir);
	return enqueue(filePath, async () => {
		const items = readAllConflicts(filePath);
		const idx = items.findIndex((item) => item.conflictId === conflictId);
		const target = idx >= 0 ? items[idx] : undefined;
		if (!target) throw new MemoryConflictError("NOT_FOUND", `Memory conflict not found: ${conflictId}`);
		if (target.resolvedAt) {
			if (target.decision === decision) return { resolved: true, conflict: target };
			throw new MemoryConflictError("ALREADY_RESOLVED", `Memory conflict ${conflictId} is already resolved`);
		}
		await onApply?.(target, decision);
		const resolved: MemoryConflictItem = { ...target, resolvedAt: new Date().toISOString(), decision };
		const next = items.slice();
		next[idx] = resolved;
		atomicWriteConflicts(filePath, next);
		return { resolved: true, conflict: resolved };
	});
}

export function readMemoryPolicy(agentDir: string): MemoryPolicySettings {
	const dir = droneDir(agentDir);
	const dirSt = lstatSync(dir, { throwIfNoEntry: false });
	if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) return { mode: "auto_reversible" };
	const file = join(dir, MEMORY_POLICY_FILE);
	const st = lstatSync(file, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return { mode: "auto_reversible" };
	try {
		if ((JSON.parse(readFileSync(file, "utf8")) as { mode?: unknown })?.mode === "strict_approval")
			return { mode: "strict_approval" };
	} catch {
		return { mode: "auto_reversible" };
	}
	return { mode: "auto_reversible" };
}

export function writeMemoryPolicy(agentDir: string, input: MemoryPolicySettings): MemoryPolicySettings {
	if (input?.mode !== "auto_reversible" && input?.mode !== "strict_approval")
		throw new MemoryConflictError("INVALID_ARGS", `Invalid memory policy mode: ${String(input?.mode)}`);
	const next: MemoryPolicySettings = { mode: input.mode };
	rethrowConflictFs(() =>
		atomicWriteTextFile(join(droneDir(agentDir), MEMORY_POLICY_FILE), `${JSON.stringify(next, null, 2)}\n`),
	);
	return next;
}
