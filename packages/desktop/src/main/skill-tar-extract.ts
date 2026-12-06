import { createReadStream, promises as fsp } from "node:fs";
import { dirname, join } from "node:path";
import { createGunzip } from "node:zlib";

const MAX_META_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_EXTRACTED_BYTES = 30 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 2000;

export interface SafeTarLimits {
	maxUncompressedBytes?: number;
	maxExtractedBytes?: number;
	maxEntries?: number;
}

interface TarEntry {
	path: string;
	typeFlag: number;
	size: number;
}

interface TarParserState {
	buffer: Buffer;
	remaining: number;
	padding: number;
	currentSize: number;
	metaType: number | null;
	entry: TarEntry | null;
	chunks: Buffer[];
	paxPath: string | null;
	gnuPath: string | null;
	eof: boolean;
	entries: number;
	extractedBytes: number;
	seenPaths: Set<string>;
	maxExtractedBytes: number;
	maxEntries: number;
}

const isRegularType = (t: number) => t === 0 || t === 48;
const isDirectoryType = (t: number) => t === 53;
const isMetadataType = (t: number) => t === 120 || t === 103 || t === 76;
const isLinkType = (t: number) => t === 49 || t === 50;

function tarString(header: Buffer, start: number, end: number): string {
	return header.subarray(start, end).toString("utf8").replace(/\0.*$/u, "");
}

function validateChecksum(header: Buffer): void {
	const raw = tarString(header, 148, 156).trim();
	if (!raw || !/^[0-7]+$/u.test(raw)) throw new Error("Malformed tar header: invalid checksum");
	const expected = Number.parseInt(raw, 8);
	let unsignedSum = 0;
	let signedSum = 0;
	for (let i = 0; i < 512; i += 1) {
		const byte = i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
		unsignedSum += byte;
		signedSum += byte > 127 ? byte - 256 : byte;
	}
	if (expected !== unsignedSum && expected !== signedSum) {
		throw new Error("Malformed tar header: checksum mismatch");
	}
}

function tarSize(header: Buffer): number {
	const text = tarString(header, 124, 136).trim().replaceAll("\0", "");
	if (!text) return 0;
	if (!/^[0-7]+$/u.test(text)) throw new Error("Malformed tar header: invalid size");
	const parsed = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Malformed tar header: size out of range");
	return parsed;
}

function parsePaxRecords(payload: Buffer): { path: string | null; hasLinkPath: boolean } {
	let offset = 0;
	let path: string | null = null;
	let hasLinkPath = false;
	while (offset < payload.length) {
		const space = payload.indexOf(0x20, offset);
		if (space < 0) break;
		const lenText = payload.subarray(offset, space).toString("ascii");
		if (!/^\d+$/u.test(lenText)) break;
		const len = Number.parseInt(lenText, 10);
		if (!Number.isSafeInteger(len) || len <= space - offset || offset + len > payload.length) break;
		const record = payload
			.subarray(space + 1, offset + len)
			.toString("utf8")
			.replace(/\n$/u, "");
		if (record.startsWith("path=")) path = record.slice(5);
		if (record.startsWith("linkpath=")) hasLinkPath = true;
		offset += len;
	}
	return { path, hasLinkPath };
}

function sanitizeArchivePath(raw: string): string {
	const cleaned = raw.replace(/\/+$/u, "");
	if (
		!cleaned ||
		cleaned.startsWith("/") ||
		cleaned.includes("\\") ||
		cleaned.includes(":") ||
		cleaned.includes("\0")
	) {
		throw new Error("Skill archive contains unsafe entry paths");
	}
	const parts = cleaned.split("/").filter((part) => part.length > 0);
	if (!parts.length || parts.some((part) => part === "." || part === "..")) {
		throw new Error("Skill archive contains unsafe entry paths");
	}
	return parts.join("/");
}

async function finishEntry(state: TarParserState, extractDir: string): Promise<void> {
	if (state.metaType !== null) {
		const payload = Buffer.concat(state.chunks);
		if (state.metaType === 120) {
			const pax = parsePaxRecords(payload);
			if (pax.hasLinkPath) throw new Error("Skill archive contains disallowed symbolic links or hardlinks");
			state.paxPath = pax.path;
		} else if (state.metaType === 76) {
			state.gnuPath = payload.toString("utf8").replace(/\0.*$/u, "");
		}
		state.metaType = null;
		state.chunks = [];
		return;
	}
	const entry = state.entry;
	if (!entry) return;
	state.entry = null;
	const target = join(extractDir, ...entry.path.split("/"));
	if (isDirectoryType(entry.typeFlag)) {
		await fsp.mkdir(target, { recursive: true });
		state.chunks = [];
		return;
	}
	const lowered = entry.path.toLowerCase();
	if (state.seenPaths.has(lowered)) throw new Error("Skill archive contains duplicate entry paths");
	state.seenPaths.add(lowered);
	const body = Buffer.concat(state.chunks);
	state.chunks = [];
	state.extractedBytes += body.byteLength;
	if (state.extractedBytes > state.maxExtractedBytes) {
		throw new Error("Skill archive exceeds 30MB size limit");
	}
	await fsp.mkdir(dirname(target), { recursive: true });
	await fsp.writeFile(target, body, { flag: "wx" });
}

async function consumeHeader(state: TarParserState, header: Buffer, extractDir: string): Promise<boolean> {
	if (header.every((b) => b === 0)) {
		state.eof = true;
		state.buffer = Buffer.alloc(0);
		return false;
	}
	validateChecksum(header);
	const typeFlag = header[156] ?? 0;
	const size = tarSize(header);
	state.currentSize = size;
	state.remaining = size;
	state.padding = 0;
	state.chunks = [];
	if (isMetadataType(typeFlag)) {
		if (size > MAX_META_BYTES) throw new Error("Malformed tar header: metadata exceeds limit");
		state.metaType = typeFlag;
		state.entry = null;
		if (size === 0) await finishEntry(state, extractDir);
		return true;
	}
	if (isLinkType(typeFlag)) throw new Error("Skill archive contains disallowed symbolic links or hardlinks");
	if (!isRegularType(typeFlag) && !isDirectoryType(typeFlag)) {
		throw new Error("Skill archive contains disallowed non-regular entries");
	}
	const name = tarString(header, 0, 100);
	const prefix = tarString(header, 345, 500);
	const rawPath = state.paxPath ?? state.gnuPath ?? (prefix ? `${prefix}/${name}` : name);
	state.paxPath = null;
	state.gnuPath = null;
	const safePath = sanitizeArchivePath(rawPath);
	state.entries += 1;
	if (state.entries > state.maxEntries) throw new Error("Skill archive exceeds entry count limit");
	if (isRegularType(typeFlag) && state.extractedBytes + size > state.maxExtractedBytes) {
		throw new Error("Skill archive exceeds 30MB size limit");
	}
	state.entry = { path: safePath, typeFlag, size };
	if (size === 0) await finishEntry(state, extractDir);
	return true;
}

async function drainBuffer(state: TarParserState, extractDir: string): Promise<void> {
	while (!state.eof) {
		if (state.remaining > 0) {
			const take = Math.min(state.remaining, state.buffer.length);
			if (!take) break;
			state.chunks.push(state.buffer.subarray(0, take));
			state.buffer = state.buffer.subarray(take);
			state.remaining -= take;
			if (state.remaining === 0) {
				const completed = state.currentSize;
				await finishEntry(state, extractDir);
				state.padding = (512 - (completed % 512)) % 512;
			}
			continue;
		}
		if (state.padding > 0) {
			const take = Math.min(state.padding, state.buffer.length);
			if (!take) break;
			state.buffer = state.buffer.subarray(take);
			state.padding -= take;
			continue;
		}
		if (state.buffer.length < 512) break;
		const header = state.buffer.subarray(0, 512);
		state.buffer = state.buffer.subarray(512);
		if (!(await consumeHeader(state, header, extractDir))) break;
	}
}

/** Pure-Node safe tar.gz extractor: blocks symlinks, hardlinks, traversal, and decompression bombs before disk write. */
export async function extractSafeTarGz(
	archivePath: string,
	extractDir: string,
	limits?: SafeTarLimits,
): Promise<void> {
	const maxUncompressed = limits?.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
	const state: TarParserState = {
		buffer: Buffer.alloc(0),
		remaining: 0,
		padding: 0,
		currentSize: 0,
		metaType: null,
		entry: null,
		chunks: [],
		paxPath: null,
		gnuPath: null,
		eof: false,
		entries: 0,
		extractedBytes: 0,
		seenPaths: new Set(),
		maxExtractedBytes: limits?.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES,
		maxEntries: limits?.maxEntries ?? DEFAULT_MAX_ENTRIES,
	};
	const source = createReadStream(archivePath);
	const gunzip = createGunzip();
	source.on("error", (err) => gunzip.destroy(err));
	source.pipe(gunzip);
	let uncompressed = 0;
	try {
		for await (const chunk of gunzip) {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			uncompressed += buf.byteLength;
			if (uncompressed > maxUncompressed) throw new Error("Skill archive exceeds 30MB size limit");
			if (state.eof) continue;
			state.buffer = Buffer.concat([state.buffer, buf]);
			await drainBuffer(state, extractDir);
		}
	} finally {
		source.destroy();
		gunzip.destroy();
	}
	if (state.remaining > 0 || state.metaType !== null || state.buffer.length > 0) {
		throw new Error("Malformed tar archive: unexpected end of stream");
	}
	await finishEntry(state, extractDir);
}
