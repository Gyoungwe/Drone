import { posix } from "node:path";
import { gunzipSync } from "node:zlib";

const TAR_BLOCK_SIZE = 512;
export const MAX_AGENT_DESKTOP_TAR_ENTRIES = 64;
export const MAX_AGENT_DESKTOP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const ALLOWED_TYPEFLAGS = new Set(["", "\0", "0", "5", "x", "g", "L"]);
const NON_NEGATIVE_INT_RE = /^\d+$/;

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
			if (!Number.isSafeInteger(value)) throw new Error("Tar numeric field exceeds safe integer range");
		}
		return value;
	}
	const raw = readCString(buf, start, length).trim();
	if (!raw) return 0;
	if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar octal field: ${raw}`);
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

function normalizeEntryPath(rawPath: string): string | null {
	if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) return null;
	if (/^[A-Za-z]:/.test(rawPath) || rawPath.startsWith("/")) return null;
	const stripped = rawPath.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
	if (!stripped || stripped === ".") return null;
	if (stripped.split("/").some((s) => s === "" || s === "." || s === "..")) return null;
	const normalized = posix.normalize(stripped);
	if (normalized.startsWith("..") || normalized.startsWith("/")) return null;
	return normalized;
}

function readRawPath(header: Uint8Array, paxPath: string | null, gnuLongPath: string | null): string {
	if (paxPath !== null) return paxPath;
	if (gnuLongPath !== null) return gnuLongPath;
	const name = readCString(header, 0, 100);
	const prefix = readCString(header, 345, 155);
	return prefix ? `${prefix}/${name}` : name;
}

/**
 * Pure-Node strict single-binary extractor for pinned `agent-desktop` `.tar.gz` archives.
 * Rejects symlinks, hardlinks, device nodes, path traversal, absolute/drive paths,
 * archive bombs (>32 MiB or >64 entries), zero matches, and duplicate binary matches.
 */
export function extractAgentDesktopBinaryFromTarGz(
	tarGzBytes: Uint8Array,
	expectedBinaryName: string,
): Buffer {
	if (!expectedBinaryName || expectedBinaryName.includes("/") || expectedBinaryName.includes("\\")) {
		throw new Error(`Invalid expected binary name: ${expectedBinaryName}`);
	}
	const tar = gunzipSync(tarGzBytes, { maxOutputLength: MAX_AGENT_DESKTOP_UNCOMPRESSED_BYTES });
	let offset = 0;
	let entryCount = 0;
	let nextPax: Record<string, string> | null = null;
	let nextGnuLong: string | null = null;
	let matched: Buffer | null = null;

	while (offset + TAR_BLOCK_SIZE <= tar.length) {
		if (isZeroBlock(tar, offset)) break;
		const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
		offset += TAR_BLOCK_SIZE;
		if (!verifyTarHeaderChecksum(header)) throw new Error("Invalid tar header checksum");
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
		if (typeflag === "5" && (rawPath === "." || rawPath === "./" || rawPath === "")) continue;
		const safePath = normalizeEntryPath(rawPath);
		if (!safePath) throw new Error(`Unsafe tar entry path: ${rawPath}`);
		entryCount += 1;
		if (entryCount > MAX_AGENT_DESKTOP_TAR_ENTRIES) {
			throw new Error("Tar archive exceeds maximum entry count");
		}
		if (typeflag === "5") continue;
		if (posix.basename(safePath) === expectedBinaryName) {
			if (matched !== null) {
				throw new Error(`Duplicate "${expectedBinaryName}" binary entries found in tar archive`);
			}
			if (data.byteLength === 0) throw new Error(`Extracted "${expectedBinaryName}" binary is empty`);
			matched = Buffer.from(data);
		}
	}
	if (!matched) {
		throw new Error(`Expected binary "${expectedBinaryName}" not found in tar archive`);
	}
	return matched;
}
