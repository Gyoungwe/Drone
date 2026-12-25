import { createReadStream, readSync } from "node:fs";

/** Single JSONL line byte cap (8 MiB). Lines exceeding this are skipped without JSON.parse. */
export const MAX_JSONL_LINE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_JSONL_CHUNK_BYTES = 64 * 1024;

export interface JsonlStreamOptions {
	readonly maxLineBytes?: number;
	readonly chunkBytes?: number;
	readonly onOversizedLine?: (byteLength: number) => void;
}

export interface JsonlStreamStats {
	readonly linesRead: number;
	readonly skippedOversized: number;
}

/**
 * Detach a small string from a larger parent buffer/string to prevent V8 SlicedString
 * from pinning megabytes of parent memory in long-lived structures.
 */
export function detachString(value: string): string {
	if (value.length === 0) return "";
	return Buffer.from(value, "utf8").toString("utf8");
}

function normalizeLimit(raw: number | undefined, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	const floored = Math.floor(raw);
	return floored >= 1 ? floored : fallback;
}

class LineScanner {
	private parts: Buffer[] = [];
	private lineBytes = 0;
	private dropping = false;
	linesRead = 0;
	skippedOversized = 0;

	constructor(
		private readonly maxLineBytes: number,
		private readonly onOversizedLine?: (byteLength: number) => void,
	) {}

	private appendSegment(segment: Buffer): void {
		if (segment.length === 0) return;
		this.lineBytes += segment.length;
		if (this.dropping) return;
		if (this.lineBytes > this.maxLineBytes) {
			this.dropping = true;
			this.parts = [];
			return;
		}
		this.parts.push(Buffer.from(segment));
	}

	private takeLine(): string | null {
		if (this.dropping) {
			const droppedBytes = this.lineBytes;
			this.dropping = false;
			this.lineBytes = 0;
			this.parts = [];
			this.skippedOversized += 1;
			this.onOversizedLine?.(droppedBytes);
			return null;
		}
		if (this.parts.length === 0) return "";
		const first = this.parts[0];
		const combined = this.parts.length === 1 && first ? first : Buffer.concat(this.parts, this.lineBytes);
		this.parts = [];
		this.lineBytes = 0;
		const end = combined.at(-1) === 0x0d ? combined.length - 1 : combined.length;
		const text = combined.toString("utf8", 0, end);
		this.linesRead += 1;
		return text;
	}

	pushChunk(chunk: Buffer, emit: (line: string) => void): void {
		let offset = 0;
		while (offset < chunk.length) {
			const nl = chunk.indexOf(0x0a, offset);
			if (nl === -1) {
				this.appendSegment(chunk.subarray(offset));
				return;
			}
			this.appendSegment(chunk.subarray(offset, nl));
			const line = this.takeLine();
			if (line !== null) emit(line);
			offset = nl + 1;
		}
	}

	flush(emit: (line: string) => void): void {
		if (this.lineBytes === 0 && !this.dropping) return;
		const line = this.takeLine();
		if (line !== null) emit(line);
	}
}

/**
 * Stream a JSONL file line-by-line without loading the entire file into memory.
 * Any single line exceeding `maxLineBytes` (default 8 MiB) is discarded mid-stream
 * before string decoding or JSON.parse, while subsequent lines continue normally.
 */
export async function forEachJsonlLine(
	filePath: string,
	onLine: (line: string) => void | Promise<void>,
	options: JsonlStreamOptions = {},
): Promise<JsonlStreamStats> {
	const maxLineBytes = normalizeLimit(options.maxLineBytes, MAX_JSONL_LINE_BYTES);
	const chunkBytes = normalizeLimit(options.chunkBytes, DEFAULT_JSONL_CHUNK_BYTES);
	const scanner = new LineScanner(maxLineBytes, options.onOversizedLine);
	const stream = createReadStream(filePath, { highWaterMark: chunkBytes });
	try {
		for await (const rawChunk of stream) {
			const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), "utf8");
			const pending: string[] = [];
			scanner.pushChunk(chunk, (line) => pending.push(line));
			for (const line of pending) await onLine(line);
		}
		const tail: string[] = [];
		scanner.flush((line) => tail.push(line));
		for (const line of tail) await onLine(line);
	} finally {
		stream.destroy();
	}
	return { linesRead: scanner.linesRead, skippedOversized: scanner.skippedOversized };
}

/**
 * Synchronous chunked JSONL line reader operating on an already-opened file descriptor.
 * Keeps peak memory bounded by one chunk + `maxLineBytes` and safely skips oversized lines.
 */
export function forEachJsonlLineFromFdSync(
	fd: number,
	onLine: (line: string) => void,
	options: JsonlStreamOptions = {},
): JsonlStreamStats {
	const maxLineBytes = normalizeLimit(options.maxLineBytes, MAX_JSONL_LINE_BYTES);
	const chunkBytes = normalizeLimit(options.chunkBytes, DEFAULT_JSONL_CHUNK_BYTES);
	const scanner = new LineScanner(maxLineBytes, options.onOversizedLine);
	const buffer = Buffer.allocUnsafe(chunkBytes);
	for (;;) {
		const bytesRead = readSync(fd, buffer, 0, chunkBytes, null);
		if (bytesRead <= 0) break;
		scanner.pushChunk(buffer.subarray(0, bytesRead), onLine);
	}
	scanner.flush(onLine);
	return { linesRead: scanner.linesRead, skippedOversized: scanner.skippedOversized };
}
