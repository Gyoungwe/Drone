import type { ArtifactCommentAnchor } from "../types";
import { detectRasterMagic, type RasterMime } from "./workspace-image-thumbnail";

export const CROP_MAX_EDGE_REGION = 1280;
export const CROP_MAX_EDGE_PIN = 1024;
export const CROP_MIN_EDGE_PIN = 256;
const PIN_VIEWPORT_RATIO = 0.28;
const REGION_PADDING_RATIO = 0.04;

export type SupportedRasterMime = RasterMime | "image/bmp";

export interface CropRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export function detectSupportedRasterMagic(buf: Buffer): SupportedRasterMime | null {
	const base = detectRasterMagic(buf);
	if (base) return base;
	return buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d ? "image/bmp" : null;
}

function readWebpDimensions(buf: Buffer): { width: number; height: number } | undefined {
	if (buf.length < 30) return undefined;
	const chunk = buf.subarray(12, 16).toString("ascii");
	if (chunk === "VP8X") {
		const w = 1 + (buf[24] ?? 0) + ((buf[25] ?? 0) << 8) + ((buf[26] ?? 0) << 16);
		const h = 1 + (buf[27] ?? 0) + ((buf[28] ?? 0) << 8) + ((buf[29] ?? 0) << 16);
		return w > 0 && h > 0 ? { width: w, height: h } : undefined;
	}
	if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
		const w = buf.readUInt16LE(26) & 0x3fff;
		const h = buf.readUInt16LE(28) & 0x3fff;
		return w > 0 && h > 0 ? { width: w, height: h } : undefined;
	}
	if (chunk === "VP8L" && buf[20] === 0x2f) {
		const bits = buf.readUInt32LE(21);
		return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
	}
	return undefined;
}

export function readSupportedRasterDimensions(
	buf: Buffer,
	mime: SupportedRasterMime,
): { width: number; height: number } | undefined {
	if (mime === "image/png" && buf.length >= 24 && buf.subarray(12, 16).toString("ascii") === "IHDR") {
		const width = buf.readUInt32BE(16);
		const height = buf.readUInt32BE(20);
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (mime === "image/gif" && buf.length >= 10) {
		const width = buf.readUInt16LE(6);
		const height = buf.readUInt16LE(8);
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (mime === "image/bmp" && buf.length >= 26) {
		const width = buf.readInt32LE(18);
		const height = Math.abs(buf.readInt32LE(22));
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (mime === "image/webp") return readWebpDimensions(buf);
	if (mime === "image/jpeg") {
		for (let i = 2; i + 8 < buf.length; ) {
			if (buf[i] !== 0xff) return undefined;
			while (i < buf.length && buf[i] === 0xff) i += 1;
			const m = buf[i++];
			if (m === undefined || m === 0xd9 || m === 0xda || i + 2 > buf.length) return undefined;
			const len = buf.readUInt16BE(i);
			if (len < 2 || i + len > buf.length) return undefined;
			const isSof =
				(m >= 0xc0 && m <= 0xc3) ||
				(m >= 0xc5 && m <= 0xc7) ||
				(m >= 0xc9 && m <= 0xcb) ||
				(m >= 0xcd && m <= 0xcf);
			if (isSof && len >= 7) {
				const height = buf.readUInt16BE(i + 3);
				const width = buf.readUInt16BE(i + 5);
				return width > 0 && height > 0 ? { width, height } : undefined;
			}
			i += len;
		}
	}
	return undefined;
}

export function computeCropRect(
	anchor: ArtifactCommentAnchor,
	imgWidth: number,
	imgHeight: number,
): { readonly crop: CropRect; readonly exactRegion?: CropRect; readonly maxEdge: number } | null {
	if (imgWidth <= 0 || imgHeight <= 0 || anchor.x === undefined || anchor.y === undefined) return null;
	if (anchor.kind === "image_region" && anchor.width !== undefined && anchor.height !== undefined) {
		const rx = Math.max(0, Math.min(imgWidth - 1, Math.round(anchor.x * imgWidth)));
		const ry = Math.max(0, Math.min(imgHeight - 1, Math.round(anchor.y * imgHeight)));
		const rw = Math.max(1, Math.min(imgWidth - rx, Math.round(anchor.width * imgWidth)));
		const rh = Math.max(1, Math.min(imgHeight - ry, Math.round(anchor.height * imgHeight)));
		const padX = Math.round(rw * REGION_PADDING_RATIO);
		const padY = Math.round(rh * REGION_PADDING_RATIO);
		const cx0 = Math.max(0, rx - padX);
		const cy0 = Math.max(0, ry - padY);
		const cx1 = Math.min(imgWidth, rx + rw + padX);
		const cy1 = Math.min(imgHeight, ry + rh + padY);
		return {
			crop: { x: cx0, y: cy0, width: Math.max(1, cx1 - cx0), height: Math.max(1, cy1 - cy0) },
			exactRegion: { x: rx, y: ry, width: rw, height: rh },
			maxEdge: CROP_MAX_EDGE_REGION,
		};
	}
	if (anchor.kind === "image_pin") {
		const cx = Math.round(anchor.x * imgWidth);
		const cy = Math.round(anchor.y * imgHeight);
		const base = Math.round(Math.min(imgWidth, imgHeight) * PIN_VIEWPORT_RATIO);
		const targetW = Math.min(
			imgWidth,
			Math.min(CROP_MAX_EDGE_PIN, Math.max(Math.min(CROP_MIN_EDGE_PIN, imgWidth), base)),
		);
		const targetH = Math.min(
			imgHeight,
			Math.min(CROP_MAX_EDGE_PIN, Math.max(Math.min(CROP_MIN_EDGE_PIN, imgHeight), base)),
		);
		const x0 = Math.max(0, Math.min(imgWidth - targetW, Math.round(cx - targetW / 2)));
		const y0 = Math.max(0, Math.min(imgHeight - targetH, Math.round(cy - targetH / 2)));
		return {
			crop: { x: x0, y: y0, width: Math.max(1, targetW), height: Math.max(1, targetH) },
			maxEdge: CROP_MAX_EDGE_PIN,
		};
	}
	return null;
}
