export const MAX_IMAGE_EDGE = 16_384;
export const MAX_IMAGE_PIXELS = 100_000_000;

export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export type RasterMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export type SupportedRasterMime = RasterMime | "image/bmp";

export interface RasterDimensions {
	readonly width: number;
	readonly height: number;
	readonly orientation?: ExifOrientation;
}

const VALID_BMP_DIB_SIZES = new Set([12, 40, 52, 56, 108, 124]);

export function isWithinImagePixelBounds(width: number, height: number): boolean {
	return (
		Number.isSafeInteger(width) &&
		Number.isSafeInteger(height) &&
		width >= 1 &&
		height >= 1 &&
		width <= MAX_IMAGE_EDGE &&
		height <= MAX_IMAGE_EDGE &&
		width * height <= MAX_IMAGE_PIXELS
	);
}

export function swapsDimensionsForOrientation(orientation: ExifOrientation): boolean {
	return orientation >= 5 && orientation <= 8;
}

export function applyOrientationToDimensions(
	width: number,
	height: number,
	orientation: ExifOrientation,
): { width: number; height: number } {
	return swapsDimensionsForOrientation(orientation) ? { width: height, height: width } : { width, height };
}

export function sipsOrientationArgs(orientation: ExifOrientation): readonly string[] {
	switch (orientation) {
		case 2:
			return ["-f", "horizontal"];
		case 3:
			return ["-r", "180"];
		case 4:
			return ["-f", "vertical"];
		case 5:
			return ["-f", "horizontal", "-r", "90"];
		case 6:
			return ["-r", "90"];
		case 7:
			return ["-r", "90", "-f", "horizontal"];
		case 8:
			return ["-r", "270"];
		default:
			return [];
	}
}

interface ExifOrientationEntry {
	readonly orientation: ExifOrientation;
	readonly valueOffset: number;
	readonly littleEndian: boolean;
	readonly fieldSize: 2 | 4;
}

function parseApp1ExifOrientation(
	buf: Buffer,
	payloadStart: number,
	payloadEnd: number,
): ExifOrientationEntry | null {
	if (payloadEnd - payloadStart < 14) return null;
	if (
		buf[payloadStart] !== 0x45 ||
		buf[payloadStart + 1] !== 0x78 ||
		buf[payloadStart + 2] !== 0x69 ||
		buf[payloadStart + 3] !== 0x66 ||
		buf[payloadStart + 4] !== 0x00 ||
		buf[payloadStart + 5] !== 0x00
	) {
		return null;
	}
	const tiffStart = payloadStart + 6;
	const b0 = buf[tiffStart];
	const b1 = buf[tiffStart + 1];
	const littleEndian = b0 === 0x49 && b1 === 0x49 ? true : b0 === 0x4d && b1 === 0x4d ? false : null;
	if (littleEndian === null) return null;
	const readU16 = (off: number) => (littleEndian ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
	const readU32 = (off: number) => (littleEndian ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
	if (readU16(tiffStart + 2) !== 0x002a) return null;
	const ifdOffset = readU32(tiffStart + 4);
	if (ifdOffset < 8 || tiffStart + ifdOffset + 2 > payloadEnd) return null;
	const ifdStart = tiffStart + ifdOffset;
	const entryCount = readU16(ifdStart);
	for (let e = 0; e < entryCount; e += 1) {
		const entryOff = ifdStart + 2 + e * 12;
		if (entryOff + 12 > payloadEnd) break;
		if (readU16(entryOff) !== 0x0112) continue;
		const fieldType = readU16(entryOff + 2);
		const count = readU32(entryOff + 4);
		if (count !== 1) return null;
		if (fieldType === 3) {
			const val = readU16(entryOff + 8);
			if (val >= 1 && val <= 8) {
				return {
					orientation: val as ExifOrientation,
					valueOffset: entryOff + 8,
					littleEndian,
					fieldSize: 2,
				};
			}
			return null;
		}
		if (fieldType === 4) {
			const val = readU32(entryOff + 8);
			if (val >= 1 && val <= 8) {
				return {
					orientation: val as ExifOrientation,
					valueOffset: entryOff + 8,
					littleEndian,
					fieldSize: 4,
				};
			}
			return null;
		}
		return null;
	}
	return null;
}

function findExifOrientationEntry(buf: Buffer): ExifOrientationEntry | null {
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
	for (let i = 2; i + 2 <= buf.length; ) {
		if (buf[i] !== 0xff) return null;
		while (i < buf.length && buf[i] === 0xff) i += 1;
		const marker = buf[i++];
		if (marker === undefined || marker === 0xd9 || marker === 0xda) return null;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
		if (i + 2 > buf.length) return null;
		const segLen = buf.readUInt16BE(i);
		if (segLen < 2 || i + segLen > buf.length) return null;
		if (marker === 0xe1) {
			const entry = parseApp1ExifOrientation(buf, i + 2, i + segLen);
			if (entry) return entry;
		}
		i += segLen;
	}
	return null;
}

export function readJpegExifOrientation(buf: Buffer): ExifOrientation {
	return findExifOrientationEntry(buf)?.orientation ?? 1;
}

export function resetJpegExifOrientation(buf: Buffer): Buffer {
	const entry = findExifOrientationEntry(buf);
	if (!entry || entry.orientation === 1) return buf;
	const copy = Buffer.from(buf);
	if (entry.fieldSize === 2) {
		if (entry.littleEndian) copy.writeUInt16LE(1, entry.valueOffset);
		else copy.writeUInt16BE(1, entry.valueOffset);
	} else {
		if (entry.littleEndian) copy.writeUInt32LE(1, entry.valueOffset);
		else copy.writeUInt32BE(1, entry.valueOffset);
	}
	return copy;
}

export function detectRasterMagic(buf: Buffer): RasterMime | null {
	if (
		buf.length >= 8 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47 &&
		buf[4] === 0x0d &&
		buf[5] === 0x0a &&
		buf[6] === 0x1a &&
		buf[7] === 0x0a
	) {
		return "image/png";
	}
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		buf.length >= 6 &&
		buf[0] === 0x47 &&
		buf[1] === 0x49 &&
		buf[2] === 0x46 &&
		buf[3] === 0x38 &&
		(buf[4] === 0x37 || buf[4] === 0x39) &&
		buf[5] === 0x61
	) {
		return "image/gif";
	}
	if (
		buf.length >= 12 &&
		buf.subarray(0, 4).toString("ascii") === "RIFF" &&
		buf.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	return null;
}

export function isValidBmpHeader(buf: Buffer): boolean {
	if (buf.length < 26 || buf[0] !== 0x42 || buf[1] !== 0x4d) return false;
	const pixelOffset = buf.readUInt32LE(10);
	const dibSize = buf.readUInt32LE(14);
	if (!VALID_BMP_DIB_SIZES.has(dibSize)) return false;
	if (buf.length < 14 + dibSize || pixelOffset < 14 + dibSize || pixelOffset > buf.length) return false;
	const planes = dibSize === 12 ? buf.readUInt16LE(22) : buf.length >= 28 ? buf.readUInt16LE(26) : 0;
	return planes === 1;
}

function readRawWebpDimensions(buf: Buffer): { width: number; height: number } | undefined {
	if (buf.length < 30) return undefined;
	const chunk = buf.subarray(12, 16).toString("ascii");
	if (chunk === "VP8X") {
		const width = 1 + (buf[24] ?? 0) + ((buf[25] ?? 0) << 8) + ((buf[26] ?? 0) << 16);
		const height = 1 + (buf[27] ?? 0) + ((buf[28] ?? 0) << 8) + ((buf[29] ?? 0) << 16);
		return { width, height };
	}
	if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
		return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
	}
	if (chunk === "VP8L" && buf[20] === 0x2f) {
		const bits = buf.readUInt32LE(21);
		return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
	}
	return undefined;
}

function readRawBmpDimensions(buf: Buffer): { width: number; height: number } | undefined {
	if (!isValidBmpHeader(buf)) return undefined;
	const dibSize = buf.readUInt32LE(14);
	if (dibSize === 12) return { width: buf.readUInt16LE(18), height: buf.readUInt16LE(20) };
	const width = buf.readInt32LE(18);
	const rawHeight = buf.readInt32LE(22);
	if (rawHeight === -2_147_483_648) return undefined;
	return { width, height: Math.abs(rawHeight) };
}

function readRawJpegDimensions(buf: Buffer): { width: number; height: number } | undefined {
	for (let i = 2; i + 8 < buf.length; ) {
		if (buf[i] !== 0xff) return undefined;
		while (i < buf.length && buf[i] === 0xff) i += 1;
		const m = buf[i++];
		if (m === undefined || m === 0xd9 || m === 0xda) return undefined;
		if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) continue;
		if (i + 2 > buf.length) return undefined;
		const len = buf.readUInt16BE(i);
		if (len < 2 || i + len > buf.length) return undefined;
		const isSof =
			(m >= 0xc0 && m <= 0xc3) ||
			(m >= 0xc5 && m <= 0xc7) ||
			(m >= 0xc9 && m <= 0xcb) ||
			(m >= 0xcd && m <= 0xcf);
		if (isSof) {
			if (len < 8 || i + 8 > buf.length) return undefined;
			const nf = buf[i + 7] ?? 0;
			if (nf < 1 || len < 8 + 3 * nf) return undefined;
			return { width: buf.readUInt16BE(i + 5), height: buf.readUInt16BE(i + 3) };
		}
		i += len;
	}
	return undefined;
}

export function readRawRasterDimensions(
	buf: Buffer,
	mime: string,
): { width: number; height: number } | undefined {
	if (
		mime === "image/png" &&
		buf.length >= 33 &&
		buf.readUInt32BE(8) === 13 &&
		buf.subarray(12, 16).toString("ascii") === "IHDR"
	) {
		return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
	}
	if (mime === "image/gif" && buf.length >= 10) {
		return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
	}
	if (mime === "image/bmp") return readRawBmpDimensions(buf);
	if (mime === "image/webp") return readRawWebpDimensions(buf);
	if (mime === "image/jpeg") return readRawJpegDimensions(buf);
	return undefined;
}

export function exceedsImagePixelLimit(
	buf: Buffer,
	mime: string,
	options?: { readonly failClosed?: boolean },
): boolean {
	const raw = readRawRasterDimensions(buf, mime);
	if (raw === undefined) return options?.failClosed !== false;
	return !isWithinImagePixelBounds(raw.width, raw.height);
}
