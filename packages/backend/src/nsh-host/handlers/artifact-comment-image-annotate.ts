import { deflateSync, inflateSync } from "node:zlib";

export interface OverviewMarker {
	readonly index: number;
	readonly kind: "image_pin" | "image_region";
	readonly x: number;
	readonly y: number;
	readonly width?: number;
	readonly height?: number;
}

type Rgb = readonly [number, number, number];
const RED: Rgb = [225, 29, 72];
const WHITE: Rgb = [255, 255, 255];
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_ANNOTATE_PIXELS = 4_000_000;
const MAX_ANNOTATE_EDGE = 4_096;
const MAX_PNG_CHUNKS = 4_096;
const MAX_IDAT_BYTES = 16 * 1024 * 1024;

const FONT_5X7: Readonly<Record<string, readonly string[]>> = {
	"#": ["01010", "11111", "01010", "01010", "11111", "01010", "00000"],
	"0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
	"1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
	"2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
	"3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
	"4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
	"5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
	"6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
	"7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
	"8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
	"9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
	const typeBuf = Buffer.from(type, "ascii");
	const lenBuf = Buffer.alloc(4);
	lenBuf.writeUInt32BE(data.length, 0);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
	return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	return pb <= pc ? b : c;
}

function unfilterPngRgba(inflated: Buffer, width: number, height: number, bpp: number): Uint8Array | null {
	const stride = width * bpp;
	const raw = new Uint8Array(height * stride);
	for (let y = 0; y < height; y += 1) {
		const f = inflated[y * (stride + 1)] ?? 0;
		const srcRow = y * (stride + 1) + 1;
		const dstRow = y * stride;
		for (let x = 0; x < stride; x += 1) {
			const val = inflated[srcRow + x] ?? 0;
			const a = x >= bpp ? (raw[dstRow + x - bpp] ?? 0) : 0;
			const b = y > 0 ? (raw[dstRow - stride + x] ?? 0) : 0;
			const c = x >= bpp && y > 0 ? (raw[dstRow - stride + x - bpp] ?? 0) : 0;
			let recon = val;
			if (f === 1) recon = (val + a) & 0xff;
			else if (f === 2) recon = (val + b) & 0xff;
			else if (f === 3) recon = (val + ((a + b) >>> 1)) & 0xff;
			else if (f === 4) recon = (val + paeth(a, b, c)) & 0xff;
			else if (f !== 0) return null;
			raw[dstRow + x] = recon;
		}
	}
	if (bpp === 4) return raw;
	const rgba = new Uint8Array(width * height * 4);
	for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
		rgba[j] = raw[i] ?? 0;
		rgba[j + 1] = raw[i + 1] ?? 0;
		rgba[j + 2] = raw[i + 2] ?? 0;
		rgba[j + 3] = 255;
	}
	return rgba;
}

function scanPngChunks(buf: Buffer): {
	readonly width: number;
	readonly height: number;
	readonly bitDepth: number;
	readonly colorType: number;
	readonly interlace: number;
	readonly idatParts: readonly Buffer[];
	readonly idatBytes: number;
} | null {
	if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
	let hdr: { width: number; height: number; bitDepth: number; colorType: number; interlace: number } | null =
		null;
	let sawIend = false;
	let chunkCount = 0;
	let idatBytes = 0;
	const idatParts: Buffer[] = [];
	for (let offset = 8; offset + 12 <= buf.length; ) {
		chunkCount += 1;
		if (chunkCount > MAX_PNG_CHUNKS) return null;
		const len = buf.readUInt32BE(offset);
		const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
		const dataStart = offset + 8;
		const dataEnd = dataStart + len;
		if (dataEnd + 4 > buf.length) return null;
		if (crc32(buf.subarray(offset + 4, dataEnd)) !== buf.readUInt32BE(dataEnd)) return null;
		if (chunkCount === 1 && (type !== "IHDR" || len !== 13)) return null;
		if (type === "IHDR") {
			if (hdr || len !== 13) return null;
			const width = buf.readUInt32BE(dataStart);
			const height = buf.readUInt32BE(dataStart + 4);
			if (width < 1 || height < 1 || buf[dataStart + 10] !== 0 || buf[dataStart + 11] !== 0) return null;
			hdr = {
				width,
				height,
				bitDepth: buf[dataStart + 8] ?? 0,
				colorType: buf[dataStart + 9] ?? -1,
				interlace: buf[dataStart + 12] ?? -1,
			};
		} else if (type === "IDAT") {
			idatBytes += len;
			if (idatBytes > MAX_IDAT_BYTES) return null;
			idatParts.push(buf.subarray(dataStart, dataEnd));
		} else if (type === "IEND") {
			if (len !== 0) return null;
			sawIend = true;
			break;
		}
		offset = dataEnd + 4;
	}
	return sawIend && hdr && idatParts.length > 0 ? { ...hdr, idatParts, idatBytes } : null;
}

function inflateIdat(
	idatParts: readonly Buffer[],
	idatBytes: number,
	maxOutputLength: number,
): Buffer | null {
	try {
		return inflateSync(Buffer.concat(idatParts, idatBytes), { maxOutputLength });
	} catch {
		return null;
	}
}

/** Validates PNG container integrity (CRC, IEND, chunk cap, IDAT cap, and decompression bomb bound). */
export function validatePngContainer(buf: Buffer): boolean {
	const s = scanPngChunks(buf);
	if (!s) return false;
	const maxRaw = Math.min(64 * 1024 * 1024, s.height * (s.width * 8 + 1));
	const inflated = inflateIdat(s.idatParts, s.idatBytes, maxRaw);
	if (!inflated) return false;
	if (s.bitDepth === 8 && s.interlace === 0 && (s.colorType === 2 || s.colorType === 6)) {
		return inflated.length === s.height * (s.width * (s.colorType === 6 ? 4 : 3) + 1);
	}
	return inflated.length > 0;
}

function decodePngRgba(buf: Buffer): { width: number; height: number; rgba: Uint8Array } | null {
	const s = scanPngChunks(buf);
	if (!s) return null;
	if (s.bitDepth !== 8 || s.interlace !== 0 || (s.colorType !== 2 && s.colorType !== 6)) return null;
	if (s.width > MAX_ANNOTATE_EDGE || s.height > MAX_ANNOTATE_EDGE || s.width * s.height > MAX_ANNOTATE_PIXELS)
		return null;
	const bpp = s.colorType === 6 ? 4 : 3;
	const expectedBytes = s.height * (s.width * bpp + 1);
	const inflated = inflateIdat(s.idatParts, s.idatBytes, expectedBytes);
	if (!inflated || inflated.length !== expectedBytes) return null;
	const rgba = unfilterPngRgba(inflated, s.width, s.height, bpp);
	return rgba ? { width: s.width, height: s.height, rgba } : null;
}

function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
	const stride = width * 4;
	const raw = Buffer.alloc(height * (stride + 1));
	for (let y = 0; y < height; y += 1) {
		const dst = y * (stride + 1);
		raw[dst] = 0;
		raw.set(rgba.subarray(y * stride, (y + 1) * stride), dst + 1);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	return Buffer.concat([
		PNG_SIG,
		makeChunk("IHDR", ihdr),
		makeChunk("IDAT", deflateSync(raw)),
		makeChunk("IEND", Buffer.alloc(0)),
	]);
}

function setPixel(rgba: Uint8Array, w: number, h: number, x: number, y: number, rgb: Rgb): void {
	if (x < 0 || y < 0 || x >= w || y >= h) return;
	const i = (y * w + x) * 4;
	rgba[i] = rgb[0];
	rgba[i + 1] = rgb[1];
	rgba[i + 2] = rgb[2];
	rgba[i + 3] = 255;
}

function fillRect(
	rgba: Uint8Array,
	w: number,
	h: number,
	x0: number,
	y0: number,
	rw: number,
	rh: number,
	rgb: Rgb,
): void {
	const x1 = Math.min(w, Math.max(0, x0 + rw));
	const y1 = Math.min(h, Math.max(0, y0 + rh));
	for (let y = Math.max(0, y0); y < y1; y += 1) {
		for (let x = Math.max(0, x0); x < x1; x += 1) setPixel(rgba, w, h, x, y, rgb);
	}
}

function strokeRect(
	rgba: Uint8Array,
	w: number,
	h: number,
	x0: number,
	y0: number,
	rw: number,
	rh: number,
	t: number,
	rgb: Rgb,
): void {
	fillRect(rgba, w, h, x0, y0, rw, t, rgb);
	fillRect(rgba, w, h, x0, y0 + rh - t, rw, t, rgb);
	fillRect(rgba, w, h, x0, y0, t, rh, rgb);
	fillRect(rgba, w, h, x0 + rw - t, y0, t, rh, rgb);
}

function drawCircle(
	rgba: Uint8Array,
	w: number,
	h: number,
	cx: number,
	cy: number,
	r: number,
	t: number,
	rgb: Rgb,
): void {
	const rOut = r + t / 2;
	const rIn = Math.max(0, r - t / 2);
	const rOut2 = rOut * rOut;
	const rIn2 = rIn * rIn;
	for (let dy = -Math.ceil(rOut); dy <= Math.ceil(rOut); dy += 1) {
		for (let dx = -Math.ceil(rOut); dx <= Math.ceil(rOut); dx += 1) {
			const d2 = dx * dx + dy * dy;
			if (d2 <= rOut2 && d2 >= rIn2) setPixel(rgba, w, h, cx + dx, cy + dy, rgb);
		}
	}
}

function drawBadge(rgba: Uint8Array, w: number, h: number, rawX: number, rawY: number, index: number): void {
	const label = `#${index}`;
	const scale = w >= 400 ? 2 : 1;
	const glyphW = 5 * scale;
	const glyphH = 7 * scale;
	const gap = scale;
	const padX = 3 * scale;
	const padY = 2 * scale;
	const bw = label.length * glyphW + Math.max(0, label.length - 1) * gap + padX * 2;
	const bh = glyphH + padY * 2;
	const bx = Math.max(1, Math.min(w - bw - 1, rawX));
	const by = Math.max(1, Math.min(h - bh - 1, rawY));
	fillRect(rgba, w, h, bx - 1, by - 1, bw + 2, bh + 2, WHITE);
	fillRect(rgba, w, h, bx, by, bw, bh, RED);
	for (let ci = 0; ci < label.length; ci += 1) {
		const glyph = FONT_5X7[label[ci] ?? ""];
		if (!glyph) continue;
		const gx = bx + padX + ci * (glyphW + gap);
		const gy = by + padY;
		for (let row = 0; row < glyph.length; row += 1) {
			const bits = glyph[row] ?? "";
			for (let col = 0; col < bits.length; col += 1) {
				if (bits[col] === "1") fillRect(rgba, w, h, gx + col * scale, gy + row * scale, scale, scale, WHITE);
			}
		}
	}
}

/** Draws high-contrast numbered red pins/boxes onto an 8-bit RGB/RGBA PNG overview buffer. */
export function annotatePngOverview(pngBuf: Buffer, markers: readonly OverviewMarker[]): Buffer | null {
	if (markers.length === 0) return pngBuf;
	try {
		const decoded = decodePngRgba(pngBuf);
		if (!decoded) return null;
		const { width, height, rgba } = decoded;
		const stroke = Math.max(2, Math.min(4, Math.round(Math.min(width, height) / 220)));
		for (const m of markers) {
			if (!Number.isFinite(m.x) || !Number.isFinite(m.y)) continue;
			if (
				m.kind === "image_region" &&
				m.width !== undefined &&
				m.height !== undefined &&
				Number.isFinite(m.width) &&
				Number.isFinite(m.height)
			) {
				const rx = Math.round(m.x * width);
				const ry = Math.round(m.y * height);
				const rw = Math.max(6, Math.round(m.width * width));
				const rh = Math.max(6, Math.round(m.height * height));
				strokeRect(rgba, width, height, rx - 1, ry - 1, rw + 2, rh + 2, stroke + 2, WHITE);
				strokeRect(rgba, width, height, rx, ry, rw, rh, stroke, RED);
				drawBadge(rgba, width, height, rx, Math.max(2, ry - 22), m.index);
			} else {
				const cx = Math.round(m.x * width);
				const cy = Math.round(m.y * height);
				const radius = Math.max(10, Math.min(20, Math.round(Math.min(width, height) * 0.024)));
				drawCircle(rgba, width, height, cx, cy, radius, stroke + 2, WHITE);
				drawCircle(rgba, width, height, cx, cy, radius, stroke, RED);
				fillRect(rgba, width, height, cx - 2, cy - 2, 5, 5, WHITE);
				fillRect(rgba, width, height, cx - 1, cy - 1, 3, 3, RED);
				drawBadge(rgba, width, height, cx + radius + 3, cy - radius, m.index);
			}
		}
		return encodePngRgba(width, height, rgba);
	} catch {
		return null;
	}
}
