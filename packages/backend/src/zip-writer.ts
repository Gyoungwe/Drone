import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntryInput {
	readonly name: string;
	readonly data: Buffer | Uint8Array | string;
	readonly mtime?: Date;
}

const UTF8_FLAG = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const VERSION_20 = 20;
const MAX_UINT32 = 0xffffffff;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

/** Reject sizes or offsets exceeding PKZIP 2.0 32-bit unsigned bounds (>4 GiB). */
export function assertZipUint32(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UINT32) {
		throw new RangeError(`${label} exceeds PKZIP 2.0 32-bit limit (${MAX_UINT32}): ${value}`);
	}
}

function hasAsciiControlChar(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

/** Validate and normalize an archive member path (POSIX relative, no traversal or control chars). */
export function assertValidZipEntryName(name: string): string {
	if (typeof name !== "string" || !name) {
		throw new Error("ZIP entry name must be a non-empty string");
	}
	if (
		hasAsciiControlChar(name) ||
		name.includes("\\") ||
		name.startsWith("/") ||
		DRIVE_PREFIX_RE.test(name)
	) {
		throw new Error(`Unsafe ZIP entry name: ${name}`);
	}
	const segments = name.split("/");
	if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
		throw new Error(`Unsafe ZIP entry path segment: ${name}`);
	}
	return segments.join("/");
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
	const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
	const month = date.getUTCMonth() + 1;
	const day = date.getUTCDate();
	const hours = date.getUTCHours();
	const minutes = date.getUTCMinutes();
	const seconds = Math.floor(date.getUTCSeconds() / 2);
	const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
	const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
	return { dosTime, dosDate };
}

function toBuffer(data: Buffer | Uint8Array | string): Buffer {
	if (Buffer.isBuffer(data)) return data;
	if (typeof data === "string") return Buffer.from(data, "utf8");
	return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

interface PreparedEntry {
	readonly nameBuf: Buffer;
	readonly compressed: Buffer;
	readonly method: number;
	readonly checksum: number;
	readonly uncompressedSize: number;
	readonly dosTime: number;
	readonly dosDate: number;
	readonly localOffset: number;
}

function buildLocalHeader(entry: PreparedEntry): Buffer {
	const header = Buffer.alloc(30 + entry.nameBuf.length);
	header.writeUInt32LE(0x04034b50, 0);
	header.writeUInt16LE(VERSION_20, 4);
	header.writeUInt16LE(UTF8_FLAG, 6);
	header.writeUInt16LE(entry.method, 8);
	header.writeUInt16LE(entry.dosTime, 10);
	header.writeUInt16LE(entry.dosDate, 12);
	header.writeUInt32LE(entry.checksum >>> 0, 14);
	header.writeUInt32LE(entry.compressed.length >>> 0, 18);
	header.writeUInt32LE(entry.uncompressedSize >>> 0, 22);
	header.writeUInt16LE(entry.nameBuf.length, 26);
	header.writeUInt16LE(0, 28);
	entry.nameBuf.copy(header, 30);
	return header;
}

function buildCentralHeader(entry: PreparedEntry): Buffer {
	const header = Buffer.alloc(46 + entry.nameBuf.length);
	header.writeUInt32LE(0x02014b50, 0);
	header.writeUInt16LE((3 << 8) | VERSION_20, 4);
	header.writeUInt16LE(VERSION_20, 6);
	header.writeUInt16LE(UTF8_FLAG, 8);
	header.writeUInt16LE(entry.method, 10);
	header.writeUInt16LE(entry.dosTime, 12);
	header.writeUInt16LE(entry.dosDate, 14);
	header.writeUInt32LE(entry.checksum >>> 0, 16);
	header.writeUInt32LE(entry.compressed.length >>> 0, 20);
	header.writeUInt32LE(entry.uncompressedSize >>> 0, 24);
	header.writeUInt16LE(entry.nameBuf.length, 28);
	header.writeUInt16LE(0, 30);
	header.writeUInt16LE(0, 32);
	header.writeUInt16LE(0, 34);
	header.writeUInt16LE(0, 36);
	header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
	header.writeUInt32LE(entry.localOffset >>> 0, 42);
	entry.nameBuf.copy(header, 46);
	return header;
}

function buildEndOfCentralDirectory(count: number, centralSize: number, centralOffset: number): Buffer {
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(count, 8);
	eocd.writeUInt16LE(count, 10);
	eocd.writeUInt32LE(centralSize >>> 0, 12);
	eocd.writeUInt32LE(centralOffset >>> 0, 16);
	eocd.writeUInt16LE(0, 20);
	return eocd;
}

/**
 * Create a standards-compliant PKZIP 2.0 archive using only Node built-in `node:zlib`.
 * Uses DEFLATE when smaller than raw bytes, otherwise STORE; rejects unsafe or duplicate member names.
 */
export function createZipArchive(entries: readonly ZipEntryInput[]): Buffer {
	if (entries.length > 0xffff) {
		throw new Error("ZIP archive exceeds maximum 65535 entries");
	}
	const seen = new Set<string>();
	const chunks: Buffer[] = [];
	const prepared: PreparedEntry[] = [];
	let offset = 0;

	for (const entry of entries) {
		const safeName = assertValidZipEntryName(entry.name);
		if (seen.has(safeName)) throw new Error(`Duplicate ZIP entry name: ${safeName}`);
		seen.add(safeName);

		const nameBuf = Buffer.from(safeName, "utf8");
		if (nameBuf.length > 0xffff) throw new Error(`ZIP entry name too long: ${safeName}`);

		const raw = toBuffer(entry.data);
		assertZipUint32(raw.length, `ZIP entry "${safeName}" uncompressed size`);
		const deflated = raw.length > 0 ? deflateRawSync(raw) : raw;
		const useDeflate = deflated.length < raw.length;
		const compressed = useDeflate ? deflated : raw;
		assertZipUint32(compressed.length, `ZIP entry "${safeName}" compressed size`);
		assertZipUint32(offset, `ZIP entry "${safeName}" local header offset`);
		const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
		const checksum = crc32(raw);
		const { dosTime, dosDate } = encodeDosDateTime(entry.mtime ?? new Date());

		const item: PreparedEntry = {
			nameBuf,
			compressed,
			method,
			checksum,
			uncompressedSize: raw.length,
			dosTime,
			dosDate,
			localOffset: offset,
		};
		const localHeader = buildLocalHeader(item);
		chunks.push(localHeader, compressed);
		offset += localHeader.length + compressed.length;
		assertZipUint32(offset, "ZIP archive offset");
		prepared.push(item);
	}

	const centralOffset = offset;
	assertZipUint32(centralOffset, "ZIP central directory offset");
	let centralSize = 0;
	for (const item of prepared) {
		const centralHeader = buildCentralHeader(item);
		chunks.push(centralHeader);
		centralSize += centralHeader.length;
	}
	assertZipUint32(centralSize, "ZIP central directory size");
	assertZipUint32(centralOffset + centralSize, "ZIP archive total size");
	chunks.push(buildEndOfCentralDirectory(prepared.length, centralSize, centralOffset));
	return Buffer.concat(chunks);
}
