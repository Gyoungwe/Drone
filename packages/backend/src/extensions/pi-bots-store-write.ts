import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ItemRecord, WaitRecord } from "@drone/shared";
import { atomicWriteFile } from "../atomic-write";
import type { PiBotsStoreLibrary } from "./pi-bots-store";

interface ItemsIndexFile {
	v: 1;
	items: Record<string, ItemRecord>;
}

interface WaitsIndexFile {
	v: 1;
	waits: Record<string, WaitRecord>;
}

interface LockPayload {
	token: string;
	pid: number;
	host: string;
	createdAt: string;
}

interface LockSnapshot {
	stat: Stats;
	owner?: LockPayload;
}

export interface FileLockOptions {
	readonly timeoutMs?: number;
	readonly staleMs?: number;
	readonly retryDelayMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_RETRY_MS = 5;
const MAX_LOCK_BYTES = 4096;

function errCode(error: unknown): string | undefined {
	return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

function isTransientWinError(error: unknown): boolean {
	return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(errCode(error) ?? "");
}

function sameInode(left: Stats, right: Stats): boolean {
	return left.ino === right.ino && left.dev === right.dev;
}

function parseLockPayload(raw: string): LockPayload | undefined {
	if (!raw.trim()) return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		if (!value || typeof value !== "object") return undefined;
		const rec = value as Record<string, unknown>;
		if (
			typeof rec.token === "string" &&
			rec.token.length > 0 &&
			typeof rec.host === "string" &&
			typeof rec.createdAt === "string" &&
			typeof rec.pid === "number" &&
			Number.isSafeInteger(rec.pid) &&
			rec.pid > 0
		) {
			return { token: rec.token, pid: rec.pid, host: rec.host, createdAt: rec.createdAt };
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return undefined;
}

function inspectLockFile(lockPath: string): LockSnapshot | undefined {
	try {
		const st = lstatSync(lockPath);
		if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1 || st.size > MAX_LOCK_BYTES) {
			throw new Error(`Unsafe lock: ${lockPath}`);
		}
		if (st.nlink === 0) return undefined;
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		const fd = openSync(lockPath, flags);
		try {
			const opened = fstatSync(fd);
			if (!opened.isFile() || !sameInode(st, opened)) return undefined;
			return { stat: opened, owner: parseLockPayload(readFileSync(fd, "utf8")) };
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		const code = errCode(error);
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP") throw new Error(`Unsafe lock: ${lockPath}`, { cause: error });
		throw error;
	}
}

function isAbandonedLock(snapshot: LockSnapshot, staleMs: number): boolean {
	const { owner, stat } = snapshot;
	const now = Date.now();
	if (now - stat.mtimeMs >= staleMs) return true;
	if (!owner) return false;
	const createdAtMs = Date.parse(owner.createdAt);
	if (Number.isFinite(createdAtMs) && now - createdAtMs >= staleMs) return true;
	if (owner.host !== hostname() || owner.pid === process.pid) return false;
	try {
		process.kill(owner.pid, 0);
		return false;
	} catch (error) {
		const code = errCode(error);
		if (code === "EPERM") return false;
		if (code === "ESRCH") return true;
		throw error;
	}
}

function createLockFile(lockPath: string): LockSnapshot {
	const owner: LockPayload = {
		token: randomUUID(),
		pid: process.pid,
		host: hostname(),
		createdAt: new Date().toISOString(),
	};
	const fd = openSync(lockPath, "wx", 0o600);
	let st: Stats | undefined;
	let writeFailed = false;
	try {
		st = fstatSync(fd);
		writeFileSync(fd, JSON.stringify(owner));
		return { stat: st, owner };
	} catch (error) {
		writeFailed = true;
		throw error;
	} finally {
		closeSync(fd);
		if (writeFailed && st) {
			try {
				if (sameInode(st, lstatSync(lockPath))) unlinkSync(lockPath);
			} catch {
				// Best-effort cleanup of partially written lock file.
			}
		}
	}
}

function releaseLockSnapshot(lockPath: string, expected: LockSnapshot): void {
	try {
		const current = inspectLockFile(lockPath);
		if (current && sameInode(current.stat, expected.stat) && current.owner?.token === expected.owner?.token) {
			unlinkSync(lockPath);
		}
	} catch (error) {
		if (errCode(error) !== "ENOENT") throw error;
	}
}

function tryAcquireOnce(lockPath: string, staleMs: number, allowReclaim = true): LockSnapshot | undefined {
	try {
		return createLockFile(lockPath);
	} catch (error) {
		if (errCode(error) !== "EEXIST") throw error;
	}
	const observed = inspectLockFile(lockPath);
	if (!observed || !isAbandonedLock(observed, staleMs)) return undefined;
	if (!allowReclaim) {
		releaseLockSnapshot(lockPath, observed);
		return undefined;
	}
	const guard = `${lockPath}.reclaim`;
	const claim = tryAcquireOnce(guard, staleMs, false);
	if (!claim) return undefined;
	try {
		releaseLockSnapshot(lockPath, observed);
	} finally {
		releaseLockSnapshot(guard, claim);
	}
	return undefined;
}

async function acquireFileLock(lockPath: string, opts?: FileLockOptions): Promise<LockSnapshot> {
	const timeoutMs = opts?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const staleMs = opts?.staleMs ?? DEFAULT_LOCK_STALE_MS;
	const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_LOCK_RETRY_MS;
	const deadline = performance.now() + timeoutMs;
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
	for (;;) {
		try {
			const lock = tryAcquireOnce(lockPath, staleMs);
			if (lock) return lock;
		} catch (error) {
			if (!isTransientWinError(error)) throw error;
		}
		if (performance.now() >= deadline) throw new Error(`File lock timeout: ${lockPath}`);
		await delay(retryDelayMs);
	}
}

/**
 * Cross-process `O_EXCL` file lock matching `@gyoungwe/node-runtime/file-lock` (`<file>.lock`).
 * Rejects symlinks/non-regular locks, executes `fn` outside the acquire retry loop,
 * and verifies inode + token ownership before unlinking.
 */
export async function withFileLock<T>(
	targetFilePath: string,
	fn: () => Promise<T>,
	opts?: FileLockOptions,
): Promise<T> {
	const lockPath = `${targetFilePath}.lock`;
	const snapshot = await acquireFileLock(lockPath, opts);
	try {
		return await fn();
	} finally {
		releaseLockSnapshot(lockPath, snapshot);
	}
}

async function readItemsIndexFile(itemsFile: string): Promise<ItemsIndexFile> {
	if (!existsSync(itemsFile)) return { v: 1, items: {} };
	const parsed = JSON.parse(await readFile(itemsFile, "utf8")) as unknown;
	const entries = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
			? (parsed as { items: unknown[] }).items
			: null;
	if (entries) {
		const items: Record<string, ItemRecord> = {};
		for (const entry of entries as ItemRecord[]) {
			if (entry && typeof entry.id === "string") items[entry.id] = entry;
		}
		return { v: 1, items };
	}
	const obj = parsed as Partial<ItemsIndexFile>;
	if (obj?.v !== 1 || !obj.items || typeof obj.items !== "object") return { v: 1, items: {} };
	return { v: 1, items: { ...obj.items } };
}

async function readWaitsIndexFile(waitsFile: string): Promise<WaitsIndexFile> {
	if (!existsSync(waitsFile)) return { v: 1, waits: {} };
	const parsed = JSON.parse(await readFile(waitsFile, "utf8")) as Partial<WaitsIndexFile>;
	if (parsed?.v !== 1 || !parsed.waits || typeof parsed.waits !== "object") return { v: 1, waits: {} };
	return { v: 1, waits: { ...parsed.waits } };
}

async function writeJsonFileAtomic(filePath: string, data: unknown): Promise<void> {
	await atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`, {
		mode: 0o600,
		dirMode: 0o700,
	});
	const readBack = JSON.parse(await readFile(filePath, "utf8")) as unknown;
	if (JSON.stringify(readBack) !== JSON.stringify(data)) {
		throw new Error(`pi-bots write verification failed for ${filePath}`);
	}
}

async function cancelArmedWaitsLegacy(waitsFile: string, itemId: string): Promise<string[]> {
	const waitsIndex = await readWaitsIndexFile(waitsFile);
	const cancelledIds: string[] = [];
	for (const [wid, wait] of Object.entries(waitsIndex.waits)) {
		if (wait.itemId === itemId && wait.status === "armed") {
			waitsIndex.waits[wid] = { ...wait, status: "cancelled" };
			cancelledIds.push(wid);
		}
	}
	if (cancelledIds.length > 0) await writeJsonFileAtomic(waitsFile, waitsIndex);
	return cancelledIds;
}

export async function closeStoredItem(
	store: PiBotsStoreLibrary,
	agentDir: string,
	itemId: string,
): Promise<{ found: boolean; item: ItemRecord | null; cancelledWaitIds: string[] }> {
	const { itemsFile, waitsFile } = store.getPiBotsPaths(agentDir);
	const result = store.closeOrDeleteItem
		? store.closeOrDeleteItem(itemId, agentDir)
		: await withFileLock(itemsFile, async () => {
				const itemsIndex = await readItemsIndexFile(itemsFile);
				const current = Object.hasOwn(itemsIndex.items, itemId) ? itemsIndex.items[itemId] : undefined;
				if (!current) return { found: false as const, item: null };
				if (current.status === "done" || current.status === "cancelled") {
					delete itemsIndex.items[itemId];
					await writeJsonFileAtomic(itemsFile, itemsIndex);
					return { found: true as const, item: null };
				}
				const { waitingOn: _drop, ...rest } = current;
				const closed: ItemRecord = {
					...rest,
					status: "cancelled",
					version: current.version + 1,
					updatedAt: new Date().toISOString(),
				};
				itemsIndex.items[itemId] = closed;
				await writeJsonFileAtomic(itemsFile, itemsIndex);
				return { found: true as const, item: closed };
			});
	if (!result.item) return { ...result, cancelledWaitIds: [] };
	const cancelledWaitIds = store.cancelArmedWaitsForItem
		? store.cancelArmedWaitsForItem(itemId, agentDir)
		: await withFileLock(waitsFile, () => cancelArmedWaitsLegacy(waitsFile, itemId));
	return { ...result, cancelledWaitIds };
}

export async function fireStoredWait(
	store: PiBotsStoreLibrary,
	agentDir: string,
	waitId: string,
	reason = "manual-trigger",
): Promise<WaitRecord | null> {
	if (store.fireWaitNow) return store.fireWaitNow(waitId, reason, agentDir);
	const { waitsFile } = store.getPiBotsPaths(agentDir);
	return withFileLock(waitsFile, async () => {
		const index = await readWaitsIndexFile(waitsFile);
		const current = Object.hasOwn(index.waits, waitId) ? index.waits[waitId] : undefined;
		if (!current) return null;
		if (current.status !== "armed") throw new Error(`wait-not-armed: ${waitId} is ${current.status}`);
		const record: WaitRecord = {
			...current,
			status: "fired",
			firedAt: new Date().toISOString(),
			firedReason: reason,
		};
		index.waits[waitId] = record;
		await writeJsonFileAtomic(waitsFile, index);
		return record;
	});
}

export async function updateStoredWait(
	store: PiBotsStoreLibrary,
	agentDir: string,
	waitId: string,
	nextDeadline?: string,
	nextPrompt?: string,
): Promise<WaitRecord | null> {
	const { waitsFile } = store.getPiBotsPaths(agentDir);
	return withFileLock(waitsFile, async () => {
		const index = await readWaitsIndexFile(waitsFile);
		const current = Object.hasOwn(index.waits, waitId) ? index.waits[waitId] : undefined;
		if (!current) return null;
		if (current.status !== "armed") throw new Error(`wait-not-armed: ${waitId} is ${current.status}`);
		const record: WaitRecord = {
			...current,
			...(nextDeadline !== undefined ? { deadlineAt: nextDeadline } : {}),
			...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
		};
		index.waits[waitId] = record;
		await writeJsonFileAtomic(waitsFile, index);
		return record;
	});
}
