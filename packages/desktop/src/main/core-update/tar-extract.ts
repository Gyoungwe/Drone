import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { FORBIDDEN_HOT_UPDATE_EXTENSIONS } from "./types";

const TAR_BLOCK_SIZE = 512;
const MAX_TAR_ENTRIES = 10_000;
const MAX_TAR_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_TAR_UNCOMPRESSED_BYTES = MAX_TAR_TOTAL_BYTES + 32 * 1024 * 1024;
const ALLOWED_TYPEFLAGS = new Set(["", "\0", "0", "5", "x", "g", "L"]);
const NON_NEGATIVE_INT_RE = /^\d+$/;

export interface SafeTarExtractResult {
	readonly files: readonly string[];
	readonly totalBytes: number;
}

/** Returns true if any segment of a relative path ends with a forbidden binary/executable extension. */
export function hasForbiddenExtension(relPath: string): boolean {
	const segments = relPath.split("/");
	for (const seg of segments) {
		const lower = seg.toLowerCase();
		for (const ext of FORBIDDEN_HOT_UPDATE_EXTENSIONS) {
			if (lower.endsWith(ext)) return true;
		}
	}
	return false;
}

/** Validates and normalizes an archive-relative POSIX path; returns null if unsafe. */
export function normalizeSafeRelativePath(rawPath: string): string | null {
	if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) return null;
	if (/^[A-Za-z]:/.test(rawPath) || rawPath.startsWith("/")) return null;
	const stripped = rawPath.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
	if (!stripped || stripped === ".") return null;
	const segments = stripped.split("/");
	if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
	const normalized = posix.normalize(stripped);
	if (normalized.startsWith("..") || normalized.startsWith("/")) return null;
	if (hasForbiddenExtension(normalized)) return null;
	return normalized;
}

function readCString(buf: Uint8Array, start: number, length: number): string {
	let end = start;
	const limit = Math.min(buf.length, start + length);
	while (end < limit && buf[end] !== 0) end += 1;
	return Buffer.from(buf.subarray(start, end)).toString("utf8");
}

function parseTarNumber(buf: Uint8Array, start: number, length: number): number {
	const first = buf[start];
	if (first !== undefined && (first & 0x80) !== 0) {
		let value = first & 0x7f;
		for (let i = 1; i < length; i += 1) {
			value = value * 256 + (buf[start + i] ?? 0);
		}
		return value;
	}
	const raw = readCString(buf, start, length).trim();
	if (!raw) return 0;
	if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar octal size: ${raw}`);
	return Number.parseInt(raw, 8);
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
	const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	const records: Record<string, string> = {};
	let offset = 0;
	while (offset < buf.length) {
		const spaceIdx = buf.indexOf(0x20, offset);
		if (spaceIdx === -1) throw new Error("Malformed PAX header: missing length delimiter");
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

function resolveTarEntrySize(
	header: Uint8Array,
	typeflag: string,
	pax: Record<string, string> | null,
): number {
	const isMetaHeader = typeflag === "x" || typeflag === "g" || typeflag === "L";
	if (!isMetaHeader && pax?.size !== undefined) {
		if (!NON_NEGATIVE_INT_RE.test(pax.size)) throw new Error(`Invalid PAX size: ${pax.size}`);
		const parsed = Number.parseInt(pax.size, 10);
		if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid PAX size");
		return parsed;
	}
	return parseTarNumber(header, 124, 12);
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
	for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
		if (buf[offset + i] !== 0) return false;
	}
	return true;
}

function assertInsideRoot(rootDir: string, relPath: string): string {
	const root = resolve(rootDir);
	const target = resolve(root, ...relPath.split("/"));
	if (target !== root && !target.startsWith(`${root}${sep}`)) {
		throw new Error(`Tar entry escapes destination root: ${relPath}`);
	}
	return target;
}

function readRawEntryPath(header: Uint8Array, paxPath: string | null, gnuLongPath: string | null): string {
	if (paxPath !== null) return paxPath;
	if (gnuLongPath !== null) return gnuLongPath;
	const name = readCString(header, 0, 100);
	const prefix = readCString(header, 345, 155);
	return prefix ? `${prefix}/${name}` : name;
}

/**
 * Safely extracts a `.tar.gz` buffer into `destDir` using only Node built-ins.
 * Rejects symlinks, hardlinks, device nodes, path traversal, forbidden extensions, and archive bombs.
 */
export function extractTarGzSafe(tarGzBytes: Uint8Array, destDir: string): SafeTarExtractResult {
	const tar = gunzipSync(tarGzBytes, { maxOutputLength: MAX_TAR_UNCOMPRESSED_BYTES });
	const root = resolve(destDir);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const extractedFiles: string[] = [];
	const seenFilesLower = new Set<string>();
	let offset = 0;
	let totalBytes = 0;
	let entryCount = 0;
	let nextPax: Record<string, string> | null = null;
	let nextGnuLongPath: string | null = null;

	while (offset + TAR_BLOCK_SIZE <= tar.length) {
		if (isZeroBlock(tar, offset)) break;
		const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
		offset += TAR_BLOCK_SIZE;
		const typeflag = String.fromCharCode(header[156] ?? 0);
		if (!ALLOWED_TYPEFLAGS.has(typeflag)) {
			throw new Error(`Disallowed tar entry typeflag: ${JSON.stringify(typeflag)}`);
		}
		const rawSize = resolveTarEntrySize(header, typeflag, nextPax);
		if (!Number.isSafeInteger(rawSize) || rawSize < 0) throw new Error("Invalid tar entry size");
		if (offset + rawSize > tar.length) throw new Error("Truncated tar entry payload");
		const data = tar.subarray(offset, offset + rawSize);
		offset += Math.ceil(rawSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;

		if (typeflag === "x") {
			nextPax = parsePaxRecords(data);
			continue;
		}
		if (typeflag === "g") continue;
		if (typeflag === "L") {
			nextGnuLongPath = Buffer.from(data).toString("utf8").replace(/\0+$/, "");
			continue;
		}

		const rawPath = readRawEntryPath(header, nextPax?.path ?? null, nextGnuLongPath);
		nextPax = null;
		nextGnuLongPath = null;
		if (typeflag === "5" && (rawPath === "." || rawPath === "./" || rawPath === "")) continue;
		const safeRel = normalizeSafeRelativePath(rawPath);
		if (!safeRel) throw new Error(`Unsafe or forbidden tar entry path: ${rawPath}`);

		entryCount += 1;
		if (entryCount > MAX_TAR_ENTRIES) throw new Error("Tar archive exceeds maximum entry count");
		const target = assertInsideRoot(root, safeRel);
		if (typeflag === "5") {
			mkdirSync(target, { recursive: true, mode: 0o700 });
			continue;
		}
		const lowerRel = safeRel.toLowerCase();
		if (seenFilesLower.has(lowerRel)) throw new Error(`Duplicate tar entry: ${safeRel}`);
		seenFilesLower.add(lowerRel);
		totalBytes += rawSize;
		if (totalBytes > MAX_TAR_TOTAL_BYTES) throw new Error("Tar archive exceeds maximum extracted size");
		mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
		writeFileSync(target, data, { mode: 0o600 });
		extractedFiles.push(safeRel);
	}
	return { files: extractedFiles, totalBytes };
}
