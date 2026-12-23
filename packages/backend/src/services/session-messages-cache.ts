import type { BigIntStats } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import type { SessionMessage } from "@drone/shared";
import { assignEntryIds, readSessionMessagesFromContent, toSessionMessages } from "../session/messages";

export const DEFAULT_MESSAGES_CACHE_MAX_ENTRIES = 64;
export const DEFAULT_MESSAGES_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_FAST_TAIL_MIN_FILE_BYTES = 128 * 1024;

export interface SessionMessagesCacheOptions {
	readonly maxEntries?: number;
	readonly maxTotalBytes?: number;
	readonly fastTailMinFileBytes?: number;
}

export interface ReadPersistedMessagesOptions {
	readonly limit?: number;
	readonly before?: number;
	readonly mediaAgentDir?: string;
}

export interface PersistedMessagesPage {
	readonly messages: SessionMessage[];
	readonly totalCount?: number;
	readonly hasMore: boolean;
	readonly nextCursor?: number;
	readonly fromTailFastPath: boolean;
}

interface FileStamp {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
	readonly size: number;
}

interface CachedSessionEntry extends FileStamp {
	readonly mediaAgentDir: string;
	readonly messages: SessionMessage[];
}

interface ParsedWindowLine {
	readonly type?: string;
	readonly id?: string;
	readonly parentId?: string | null;
	readonly message?: { readonly role?: string; readonly toolCallId?: string; readonly content?: unknown };
}

const toFileStamp = (info: BigIntStats): FileStamp => ({
	dev: info.dev,
	ino: info.ino,
	mtimeNs: info.mtimeNs,
	ctimeNs: info.ctimeNs,
	size: Number(info.size),
});

const readFileStamp = async (filePath: string): Promise<FileStamp> =>
	toFileStamp(await stat(filePath, { bigint: true }));

const sameFileStamp = (a: FileStamp, b: FileStamp): boolean =>
	a.size === b.size &&
	a.mtimeNs === b.mtimeNs &&
	a.ctimeNs === b.ctimeNs &&
	a.ino === b.ino &&
	a.dev === b.dev;

const matchesStamp = (entry: CachedSessionEntry, stamp: FileStamp, mediaAgentDir: string): boolean =>
	sameFileStamp(entry, stamp) && entry.mediaAgentDir === mediaAgentDir;

export function sliceMessagesPage(
	all: readonly SessionMessage[],
	options: ReadPersistedMessagesOptions,
): PersistedMessagesPage {
	const totalCount = all.length;
	const end =
		options.before !== undefined && Number.isFinite(options.before)
			? Math.max(0, Math.min(totalCount, Math.floor(options.before)))
			: totalCount;
	const limit =
		options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
			? Math.floor(options.limit)
			: end;
	const start = Math.max(0, end - limit);
	return {
		messages: all.slice(start, end),
		totalCount,
		hasMore: start > 0,
		...(start > 0 ? { nextCursor: start } : {}),
		fromTailFastPath: false,
	};
}

function collectToolCallIds(content: unknown, target: Set<string>): void {
	if (!Array.isArray(content)) return;
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall") {
			const id = (block as { id?: unknown }).id;
			if (typeof id === "string" && id) target.add(id);
		}
	}
}

function parseSafeTailRawMessages(tailText: string): {
	raws: unknown[];
	branch: Array<{ type: "message"; id: string; message: unknown }>;
	reachedRoot: boolean;
} | null {
	const entries: ParsedWindowLine[] = [];
	for (const rawLine of tailText.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		try {
			entries.push(JSON.parse(trimmed) as ParsedWindowLine);
		} catch {
			return null;
		}
	}
	if (entries.length === 0) return null;
	const byId = new Map<string, ParsedWindowLine>();
	for (const entry of entries) {
		if (entry.type !== "session" && typeof entry.id === "string") byId.set(entry.id, entry);
	}
	const rawBranch: ParsedWindowLine[] = [];
	let cursor: ParsedWindowLine | null = entries.at(-1) ?? null;
	let reachedRoot = false;
	while (cursor && cursor.type !== "session") {
		rawBranch.push(cursor);
		if (cursor.parentId === null || cursor.parentId === undefined) {
			reachedRoot = true;
			break;
		}
		cursor = typeof cursor.parentId === "string" ? (byId.get(cursor.parentId) ?? null) : null;
	}
	rawBranch.reverse();
	const knownToolCalls = new Set<string>();
	const raws: unknown[] = [];
	const branch: Array<{ type: "message"; id: string; message: unknown }> = [];
	for (const entry of rawBranch) {
		if (entry.type !== "message" || !entry.message) return null;
		if (entry.message.role === "assistant") collectToolCallIds(entry.message.content, knownToolCalls);
		else if (
			entry.message.role === "toolResult" &&
			typeof entry.message.toolCallId === "string" &&
			!knownToolCalls.has(entry.message.toolCallId)
		) {
			return null;
		}
		raws.push(entry.message);
		if (typeof entry.id === "string") branch.push({ type: "message", id: entry.id, message: entry.message });
	}
	return { raws, branch, reachedRoot };
}

async function tryReadTailWindow(
	filePath: string,
	stamp: FileStamp,
	limit: number,
	mediaAgentDir: string,
): Promise<PersistedMessagesPage | null> {
	const tailBytes = Math.min(stamp.size, Math.max(32 * 1024, limit * 1536));
	if (tailBytes >= stamp.size) return null;
	const fh = await open(filePath, "r");
	try {
		const fhStamp = toFileStamp(await fh.stat({ bigint: true }));
		if (!sameFileStamp(fhStamp, stamp)) return null;
		const tailBuf = Buffer.allocUnsafe(tailBytes);
		const tailRead = await fh.read(tailBuf, 0, tailBytes, stamp.size - tailBytes);
		const actualTail = tailBuf.subarray(0, tailRead.bytesRead);
		const firstNl = actualTail.indexOf(0x0a);
		if (firstNl === -1 || firstNl + 1 >= actualTail.length) return null;
		const parsed = parseSafeTailRawMessages(actualTail.subarray(firstNl + 1).toString("utf8"));
		if (!parsed) return null;
		const projected = toSessionMessages(parsed.raws, { mediaAgentDir });
		assignEntryIds(projected, parsed.branch);
		if (projected.length < limit) return null;
		const hasMore = !parsed.reachedRoot || projected.length > limit;
		return {
			messages: projected.slice(-limit),
			...(parsed.reachedRoot ? { totalCount: projected.length } : {}),
			hasMore,
			...(parsed.reachedRoot && hasMore ? { nextCursor: projected.length - limit } : {}),
			fromTailFastPath: true,
		};
	} catch {
		return null;
	} finally {
		await fh.close();
	}
}

function canUseFastTail(
	options: ReadPersistedMessagesOptions,
	size: number,
	minBytes: number,
): number | null {
	if (options.before !== undefined || size < minBytes) return null;
	if (options.limit === undefined || !Number.isFinite(options.limit) || options.limit <= 0) return null;
	return Math.floor(options.limit);
}

/**
 * Bounded LRU cache for persisted JSONL session histories keyed by `(filePath, mtimeMs, mtimeNs, size, mediaAgentDir)`.
 * Coalesces concurrent reads of the same file version and supports a fast tail-window reader for large cold files.
 */
export class PersistedSessionMessagesCache {
	private readonly maxEntries: number;
	private readonly maxTotalBytes: number;
	private readonly fastTailMinFileBytes: number;
	private readonly entries = new Map<string, CachedSessionEntry>();
	private readonly inFlight = new Map<string, Promise<SessionMessage[]>>();
	private generation = 0;
	private totalBytes = 0;

	constructor(options: SessionMessagesCacheOptions = {}) {
		this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MESSAGES_CACHE_MAX_ENTRIES);
		this.maxTotalBytes = Math.max(1024, options.maxTotalBytes ?? DEFAULT_MESSAGES_CACHE_MAX_BYTES);
		this.fastTailMinFileBytes = Math.max(
			1024,
			options.fastTailMinFileBytes ?? DEFAULT_FAST_TAIL_MIN_FILE_BYTES,
		);
	}

	async readAll(filePath: string, mediaAgentDir: string): Promise<SessionMessage[]> {
		const stamp = await this.statOrInvalidate(filePath);
		const cached = this.getFresh(filePath, stamp, mediaAgentDir);
		if (cached) return cached.messages.slice();

		const gen = this.generation;
		const inFlightKey = `${filePath}\0${mediaAgentDir}\0${stamp.dev}\0${stamp.ino}\0${stamp.mtimeNs}\0${stamp.ctimeNs}\0${stamp.size}\0${gen}`;
		const existing = this.inFlight.get(inFlightKey);
		if (existing) return (await existing).slice();

		const loadPromise = this.loadAndStore(filePath, stamp, mediaAgentDir, gen).finally(() => {
			this.inFlight.delete(inFlightKey);
		});
		this.inFlight.set(inFlightKey, loadPromise);
		return (await loadPromise).slice();
	}

	async readTail(
		filePath: string,
		options: ReadPersistedMessagesOptions & { readonly mediaAgentDir: string },
	): Promise<PersistedMessagesPage> {
		const stamp = await this.statOrInvalidate(filePath);
		const cached = this.getFresh(filePath, stamp, options.mediaAgentDir);
		if (cached) return sliceMessagesPage(cached.messages, options);

		const fastLimit = canUseFastTail(options, stamp.size, this.fastTailMinFileBytes);
		if (fastLimit !== null) {
			const fastPage = await tryReadTailWindow(filePath, stamp, fastLimit, options.mediaAgentDir);
			if (fastPage) return fastPage;
		}
		return sliceMessagesPage(await this.readAll(filePath, options.mediaAgentDir), options);
	}

	invalidate(filePath?: string): void {
		this.generation += 1;
		if (filePath === undefined) {
			this.entries.clear();
			this.totalBytes = 0;
			return;
		}
		const prev = this.entries.get(filePath);
		if (!prev) return;
		this.entries.delete(filePath);
		this.totalBytes = Math.max(0, this.totalBytes - prev.size);
	}

	size(): number {
		return this.entries.size;
	}

	private async statOrInvalidate(filePath: string): Promise<FileStamp> {
		try {
			return await readFileStamp(filePath);
		} catch (error) {
			this.invalidate(filePath);
			throw error;
		}
	}

	private getFresh(
		filePath: string,
		stamp: FileStamp,
		mediaAgentDir: string,
	): CachedSessionEntry | undefined {
		const entry = this.entries.get(filePath);
		if (!entry) return undefined;
		if (!matchesStamp(entry, stamp, mediaAgentDir)) {
			this.invalidate(filePath);
			return undefined;
		}
		this.entries.delete(filePath);
		this.entries.set(filePath, entry);
		return entry;
	}

	private async loadAndStore(
		filePath: string,
		stamp: FileStamp,
		mediaAgentDir: string,
		gen: number,
	): Promise<SessionMessage[]> {
		const fh = await open(filePath, "r");
		let content: string;
		let beforeStamp: FileStamp;
		try {
			beforeStamp = toFileStamp(await fh.stat({ bigint: true }));
			content = await fh.readFile("utf8");
		} finally {
			await fh.close();
		}
		const messages = readSessionMessagesFromContent(content, undefined, { mediaAgentDir });
		const afterStamp = await readFileStamp(filePath).catch(() => null);
		if (
			this.generation === gen &&
			afterStamp &&
			sameFileStamp(beforeStamp, stamp) &&
			sameFileStamp(afterStamp, beforeStamp)
		) {
			this.put(filePath, { ...afterStamp, mediaAgentDir, messages });
		}
		return messages;
	}

	private put(filePath: string, entry: CachedSessionEntry): void {
		this.invalidate(filePath);
		if (entry.size > this.maxTotalBytes) return;
		this.entries.set(filePath, entry);
		this.totalBytes += entry.size;
		while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
			const oldestKey = this.entries.keys().next().value;
			if (oldestKey === undefined) break;
			this.invalidate(oldestKey);
		}
	}
}

/** Standalone helper for tail-paged persisted session history reads without instantiating a service. */
export async function readPersistedSessionMessagesTail(
	filePath: string,
	options: ReadPersistedMessagesOptions = {},
	cache?: PersistedSessionMessagesCache,
): Promise<PersistedMessagesPage> {
	const mediaAgentDir = options.mediaAgentDir ?? "";
	if (cache) return cache.readTail(filePath, { ...options, mediaAgentDir });
	const stamp = await readFileStamp(filePath);
	const fastLimit = canUseFastTail(options, stamp.size, DEFAULT_FAST_TAIL_MIN_FILE_BYTES);
	if (fastLimit !== null) {
		const fastPage = await tryReadTailWindow(filePath, stamp, fastLimit, mediaAgentDir);
		if (fastPage) return fastPage;
	}
	const content = await readFile(filePath, "utf8");
	return sliceMessagesPage(readSessionMessagesFromContent(content, undefined, { mediaAgentDir }), options);
}
