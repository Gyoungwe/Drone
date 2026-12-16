import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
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

export interface FileLockOptions {
	readonly timeoutMs?: number;
	readonly staleMs?: number;
	readonly retryDelayMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_RETRY_MS = 20;

function isErrnoCode(error: unknown, code: string): boolean {
	return Boolean(error) && typeof error === "object" && (error as NodeJS.ErrnoException).code === code;
}

function isProcessDead(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return isErrnoCode(error, "ESRCH");
	}
}

async function readLockOwner(lockPath: string): Promise<LockPayload | undefined> {
	try {
		const parsed = JSON.parse(await readFile(lockPath, "utf8")) as Partial<LockPayload>;
		if (
			typeof parsed.token === "string" &&
			typeof parsed.pid === "number" &&
			typeof parsed.host === "string" &&
			typeof parsed.createdAt === "string"
		) {
			return parsed as LockPayload;
		}
		return undefined;
	} catch (error) {
		if (error instanceof SyntaxError || isErrnoCode(error, "ENOENT")) return undefined;
		throw error;
	}
}

async function releaseLockIfOwned(lockPath: string, token: string): Promise<void> {
	const current = await readLockOwner(lockPath);
	if (current?.token !== token) return;
	try {
		await unlink(lockPath);
	} catch (error) {
		if (!isErrnoCode(error, "ENOENT")) throw error;
	}
}

async function tryReclaimStaleLock(lockPath: string, staleMs: number): Promise<void> {
	const current = await readLockOwner(lockPath);
	if (current) {
		const ageMs = Date.now() - Date.parse(current.createdAt);
		const expired = !Number.isFinite(ageMs) || ageMs > staleMs;
		const deadOwner = current.host === hostname() && isProcessDead(current.pid);
		if (expired || deadOwner) await releaseLockIfOwned(lockPath, current.token);
		return;
	}
	try {
		const info = await stat(lockPath);
		if (Date.now() - info.mtimeMs > staleMs) await unlink(lockPath);
	} catch (error) {
		if (!isErrnoCode(error, "ENOENT")) throw error;
	}
}

async function acquireFileLock(lockPath: string, opts?: FileLockOptions): Promise<string> {
	const token = randomUUID();
	const timeoutMs = opts?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const staleMs = opts?.staleMs ?? DEFAULT_LOCK_STALE_MS;
	const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_LOCK_RETRY_MS;
	const deadline = Date.now() + timeoutMs;
	await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
	for (;;) {
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await open(lockPath, "wx", 0o600);
		} catch (error) {
			if (!isErrnoCode(error, "EEXIST") || Date.now() > deadline) throw error;
			await tryReclaimStaleLock(lockPath, staleMs);
			await delay(retryDelayMs);
			continue;
		}
		const payload: LockPayload = {
			token,
			pid: process.pid,
			host: hostname(),
			createdAt: new Date().toISOString(),
		};
		try {
			await handle.writeFile(JSON.stringify(payload), "utf8");
		} catch (error) {
			try {
				await unlink(lockPath);
			} catch (unlinkErr) {
				if (!isErrnoCode(unlinkErr, "ENOENT")) throw unlinkErr;
			}
			throw error;
		} finally {
			await handle.close();
		}
		return token;
	}
}

/**
 * Cross-process `O_EXCL` file lock compatible with `@gyoungwe/pi-bots` (`<file>.lock`).
 * Executes `fn` outside the acquire retry loop and verifies token ownership before unlink.
 */
export async function withFileLock<T>(
	targetFilePath: string,
	fn: () => Promise<T>,
	opts?: FileLockOptions,
): Promise<T> {
	const lockPath = `${targetFilePath}.lock`;
	const token = await acquireFileLock(lockPath, opts);
	try {
		return await fn();
	} finally {
		await releaseLockIfOwned(lockPath, token);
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
