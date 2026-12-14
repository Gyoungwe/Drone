import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { NSH_HOT_MANIFEST_FILENAME, NSH_HOT_MANIFEST_SIG_FILENAME } from "./nsh-updater-crypto";

const TAR_BLOCK_SIZE = 512;
const MAX_TAR_ENTRIES = 10_000;
const MAX_TAR_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_TAR_UNCOMPRESSED_BYTES = MAX_TAR_TOTAL_BYTES + 16 * 1024 * 1024;
const ALLOWED_TYPEFLAGS = new Set(["", "\0", "0", "5", "x", "g", "L"]);
const NON_NEGATIVE_INT_RE = /^\d+$/;
const FORBIDDEN_EXTENSIONS = [
	".node",
	".dylib",
	".so",
	".dll",
	".exe",
	".framework",
	".app",
	".ps1",
	".bat",
	".cmd",
	".com",
	".msi",
	".pkg",
	".dmg",
];

export interface SafeTarExtractResult {
	readonly files: readonly string[];
	readonly totalBytes: number;
}

interface ExtractState {
	readonly root: string;
	readonly files: string[];
	readonly seenLower: Set<string>;
	totalBytes: number;
	entryCount: number;
}

function hasForbiddenExtension(relPath: string): boolean {
	return relPath.split("/").some((seg) => {
		const lower = seg.toLowerCase();
		return FORBIDDEN_EXTENSIONS.some((ext) => lower.endsWith(ext));
	});
}

function normalizeSafeRelativePath(rawPath: string): string | null {
	if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) return null;
	if (/^[A-Za-z]:/.test(rawPath) || rawPath.startsWith("/")) return null;
	const stripped = rawPath.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
	if (!stripped || stripped === ".") return null;
	if (stripped.split("/").some((s) => s === "" || s === "." || s === "..")) return null;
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
		if ((first & 0x40) !== 0) throw new Error("Negative tar base-256 numeric field");
		let value = first & 0x3f;
		for (let i = 1; i < length; i += 1) {
			value = value * 256 + (buf[start + i] ?? 0);
			if (!Number.isSafeInteger(value))
				throw new Error("Tar base-256 numeric field exceeds safe integer range");
		}
		return value;
	}
	const raw = readCString(buf, start, length).trim();
	if (!raw) return 0;
	if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar octal size: ${raw}`);
	return Number.parseInt(raw, 8);
}

function verifyTarHeaderChecksum(header: Uint8Array): boolean {
	if (header.length < TAR_BLOCK_SIZE) return false;
	const raw = readCString(header, 148, 8).trim();
	if (!/^[0-7]+$/.test(raw)) return false;
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
		sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
	}
	return sum === Number.parseInt(raw, 8);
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

function resolveTarSize(header: Uint8Array, typeflag: string, pax: Record<string, string> | null): number {
	if (typeflag !== "x" && typeflag !== "g" && typeflag !== "L" && pax?.size !== undefined) {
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

function readRawPath(header: Uint8Array, paxPath: string | null, gnuLongPath: string | null): string {
	if (paxPath !== null) return paxPath;
	if (gnuLongPath !== null) return gnuLongPath;
	const name = readCString(header, 0, 100);
	const prefix = readCString(header, 345, 155);
	return prefix ? `${prefix}/${name}` : name;
}

function assertInsideRoot(root: string, relPath: string): string {
	const target = resolve(root, ...relPath.split("/"));
	if (target !== root && !target.startsWith(`${root}${sep}`)) {
		throw new Error(`Tar entry escapes destination root: ${relPath}`);
	}
	return target;
}

function writeSafeTarEntry(state: ExtractState, typeflag: string, rawPath: string, data: Uint8Array): void {
	if (typeflag === "5" && (rawPath === "." || rawPath === "./" || rawPath === "")) return;
	const safeRel = normalizeSafeRelativePath(rawPath);
	if (!safeRel) throw new Error(`Unsafe or forbidden tar entry path: ${rawPath}`);
	if (safeRel === NSH_HOT_MANIFEST_FILENAME || safeRel === NSH_HOT_MANIFEST_SIG_FILENAME) {
		throw new Error(`Tarball must not contain reserved metadata file: ${safeRel}`);
	}
	state.entryCount += 1;
	if (state.entryCount > MAX_TAR_ENTRIES) throw new Error("Tar archive exceeds maximum entry count");
	const target = assertInsideRoot(state.root, safeRel);
	if (typeflag === "5") {
		mkdirSync(target, { recursive: true, mode: 0o700 });
		return;
	}
	const lower = safeRel.toLowerCase();
	if (state.seenLower.has(lower)) throw new Error(`Duplicate tar entry: ${safeRel}`);
	state.seenLower.add(lower);
	state.totalBytes += data.byteLength;
	if (state.totalBytes > MAX_TAR_TOTAL_BYTES) throw new Error("Tar archive exceeds maximum extracted size");
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	writeFileSync(target, data, { mode: 0o600, flag: "wx" });
	state.files.push(safeRel);
}

/**
 * Safely extracts a `.tar.gz` archive into `destDir` using only Node built-ins.
 * Rejects symlinks, hardlinks, path traversal, forbidden binaries, and archive bombs.
 */
export function extractHotTarGzSafe(tarGzBytes: Uint8Array, destDir: string): SafeTarExtractResult {
	const tar = gunzipSync(tarGzBytes, { maxOutputLength: MAX_TAR_UNCOMPRESSED_BYTES });
	const root = resolve(destDir);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const state: ExtractState = { root, files: [], seenLower: new Set(), totalBytes: 0, entryCount: 0 };
	let offset = 0;
	let nextPax: Record<string, string> | null = null;
	let nextGnuLong: string | null = null;

	while (offset + TAR_BLOCK_SIZE <= tar.length) {
		if (isZeroBlock(tar, offset)) break;
		const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
		offset += TAR_BLOCK_SIZE;
		if (!verifyTarHeaderChecksum(header)) {
			throw new Error("Invalid tar header checksum");
		}
		const typeflag = String.fromCharCode(header[156] ?? 0);
		if (!ALLOWED_TYPEFLAGS.has(typeflag)) {
			throw new Error(`Disallowed tar entry typeflag: ${JSON.stringify(typeflag)}`);
		}
		const size = resolveTarSize(header, typeflag, nextPax);
		if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
			throw new Error("Invalid or truncated tar entry payload");
		}
		const data = tar.subarray(offset, offset + size);
		offset += Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
		if (typeflag === "x") {
			nextPax = parsePaxRecords(data);
			continue;
		}
		if (typeflag === "g") continue;
		if (typeflag === "L") {
			nextGnuLong = Buffer.from(data).toString("utf8").replace(/\0+$/, "");
			continue;
		}
		const rawPath = readRawPath(header, nextPax?.path ?? null, nextGnuLong);
		nextPax = null;
		nextGnuLong = null;
		writeSafeTarEntry(state, typeflag, rawPath, data);
	}
	return { files: state.files, totalBytes: state.totalBytes };
}
