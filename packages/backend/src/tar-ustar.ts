import { posix } from "node:path";
import { gunzipSync } from "node:zlib";

export const TAR_BLOCK_SIZE = 512;
const ALLOWED_STRICT_TYPEFLAGS = new Set(["", "\0", "0", "5", "x", "g", "L"]);
const NON_NEGATIVE_INT_RE = /^\d+$/;

export interface StrictTarEntry {
	readonly typeflag: string;
	readonly rawPath: string;
	readonly data: Uint8Array;
}

export function readTarString(buf: Uint8Array, start: number, len: number): string {
	let end = start;
	const limit = Math.min(buf.length, start + len);
	while (end < limit && buf[end] !== 0) end += 1;
	return Buffer.from(buf.subarray(start, end)).toString("utf8");
}

export function readTarNumber(buf: Buffer, start: number, len: number, allowBase256 = true): number {
	if (allowBase256 && ((buf[start] ?? 0) & 0x80) !== 0) {
		let val = 0;
		for (let i = start + 1; i < start + len; i += 1) val = val * 256 + (buf[i] ?? 0);
		return val;
	}
	const text = readTarString(buf, start, len).trim();
	if (!text) return 0;
	const parsed = Number.parseInt(text, 8);
	if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid tar numeric field: ${text}`);
	return parsed;
}

export function isZeroTarBlock(tar: Uint8Array, offset: number): boolean {
	for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
		if (tar[offset + i] !== 0) return false;
	}
	return true;
}

export function verifyTarHeaderChecksum(header: Uint8Array): boolean {
	if (header.length < TAR_BLOCK_SIZE) return false;
	const raw = readTarString(header, 148, 8).trim();
	if (!/^[0-7]+$/.test(raw)) return false;
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
		sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
	}
	return sum === Number.parseInt(raw, 8);
}

export function nextTarBlockOffset(dataStart: number, size: number): number {
	return dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
}

function parseStrictTarNumber(buf: Uint8Array, start: number, length: number): number {
	const first = buf[start];
	if (first !== undefined && (first & 0x80) !== 0) {
		if ((first & 0x40) !== 0) throw new Error("Negative tar base-256 numeric field");
		let value = first & 0x3f;
		for (let i = 1; i < length; i += 1) {
			value = value * 256 + (buf[start + i] ?? 0);
			if (!Number.isSafeInteger(value)) throw new Error("Tar numeric field exceeds safe integer range");
		}
		return value;
	}
	const raw = readTarString(buf, start, length).trim();
	if (!raw) return 0;
	if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar octal field: ${raw}`);
	return Number.parseInt(raw, 8);
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
	const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	const records: Record<string, string> = {};
	let offset = 0;
	while (offset < buf.length) {
		const spaceIdx = buf.indexOf(0x20, offset);
		if (spaceIdx === -1) throw new Error("Malformed PAX header");
		const lenStr = buf.subarray(offset, spaceIdx).toString("ascii");
		if (!NON_NEGATIVE_INT_RE.test(lenStr)) throw new Error(`Malformed PAX length: ${lenStr}`);
		const len = Number.parseInt(lenStr, 10);
		if (!Number.isSafeInteger(len) || len <= spaceIdx - offset + 1 || offset + len > buf.length) {
			throw new Error(`Invalid PAX record length: ${len}`);
		}
		const end = offset + len;
		const contentEnd = buf[end - 1] === 0x0a ? end - 1 : end;
		const record = buf.subarray(spaceIdx + 1, contentEnd).toString("utf8");
		const eqIdx = record.indexOf("=");
		if (eqIdx > 0) records[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
		offset = end;
	}
	return records;
}

function resolveStrictTarSize(
	header: Uint8Array,
	typeflag: string,
	pax: Record<string, string> | null,
): number {
	if (typeflag !== "x" && typeflag !== "g" && typeflag !== "L" && pax?.size !== undefined) {
		if (!NON_NEGATIVE_INT_RE.test(pax.size)) throw new Error(`Invalid PAX size: ${pax.size}`);
		const parsed = Number.parseInt(pax.size, 10);
		if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid PAX size");
		return parsed;
	}
	return parseStrictTarNumber(header, 124, 12);
}

function readRawTarPath(header: Uint8Array, paxPath: string | null, gnuLongPath: string | null): string {
	if (paxPath !== null) return paxPath;
	if (gnuLongPath !== null) return gnuLongPath;
	const name = readTarString(header, 0, 100);
	const prefix = readTarString(header, 345, 155);
	return prefix ? `${prefix}/${name}` : name;
}

export function normalizeSafeTarPath(rawPath: string): string | null {
	if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) return null;
	if (/^[A-Za-z]:/.test(rawPath) || rawPath.startsWith("/")) return null;
	const stripped = rawPath.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
	if (!stripped || stripped === ".") return null;
	if (stripped.split("/").some((s) => s === "" || s === "." || s === "..")) return null;
	const normalized = posix.normalize(stripped);
	if (normalized.startsWith("..") || normalized.startsWith("/")) return null;
	return normalized;
}

/**
 * Strictly iterates file/directory entries of a `.tar.gz` archive.
 * Enforces gzip expansion limit, header checksums, safe typeflags, PAX/GNU long names, and payload bounds.
 */
export function walkStrictTarGzEntries(
	tarGzBytes: Uint8Array,
	options: { readonly maxUncompressedBytes: number },
	onEntry: (entry: StrictTarEntry) => void,
): void {
	const tar = gunzipSync(tarGzBytes, { maxOutputLength: options.maxUncompressedBytes });
	let offset = 0;
	let nextPax: Record<string, string> | null = null;
	let nextGnuLong: string | null = null;

	while (offset + TAR_BLOCK_SIZE <= tar.length) {
		if (isZeroTarBlock(tar, offset)) break;
		const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
		offset += TAR_BLOCK_SIZE;
		if (!verifyTarHeaderChecksum(header)) throw new Error("Invalid tar header checksum");
		const typeflag = String.fromCharCode(header[156] ?? 0);
		if (!ALLOWED_STRICT_TYPEFLAGS.has(typeflag)) {
			throw new Error(`Disallowed tar entry typeflag: ${JSON.stringify(typeflag)}`);
		}
		const size = resolveStrictTarSize(header, typeflag, nextPax);
		if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
			throw new Error("Invalid or truncated tar entry payload");
		}
		const data = tar.subarray(offset, offset + size);
		offset = nextTarBlockOffset(offset, size);
		if (typeflag === "x") {
			nextPax = parsePaxRecords(data);
			continue;
		}
		if (typeflag === "g") continue;
		if (typeflag === "L") {
			nextGnuLong = Buffer.from(data).toString("utf8").replace(/\0+$/, "");
			continue;
		}
		const rawPath = readRawTarPath(header, nextPax?.path ?? null, nextGnuLong);
		nextPax = null;
		nextGnuLong = null;
		onEntry({ typeflag, rawPath, data });
	}
}
