import { join } from "node:path";
import type { ArtifactCommentAnchor } from "../types";
import { detectRasterMagic, type RasterMime } from "./workspace-image-thumbnail";

export const CROP_MAX_EDGE_REGION = 1280;
export const CROP_MAX_EDGE_PIN = 1024;
export const CROP_MIN_EDGE_PIN = 256;
export const MAX_RASTER_EDGE = 16_384;
export const MAX_RASTER_PIXELS = 100_000_000;
const PIN_VIEWPORT_RATIO = 0.28;
const REGION_PADDING_RATIO = 0.04;
const VALID_BMP_DIB_SIZES = new Set([12, 40, 52, 56, 108, 124]);

export type SupportedRasterMime = RasterMime | "image/bmp";

export interface CropRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

function validRasterDims(width: number, height: number): { width: number; height: number } | undefined {
	if (
		!Number.isSafeInteger(width) ||
		!Number.isSafeInteger(height) ||
		width < 1 ||
		height < 1 ||
		width > MAX_RASTER_EDGE ||
		height > MAX_RASTER_EDGE ||
		width * height > MAX_RASTER_PIXELS
	) {
		return undefined;
	}
	return { width, height };
}

function isValidBmpHeader(buf: Buffer): boolean {
	if (buf.length < 26 || buf[0] !== 0x42 || buf[1] !== 0x4d) return false;
	const pixelOffset = buf.readUInt32LE(10);
	const dibSize = buf.readUInt32LE(14);
	if (!VALID_BMP_DIB_SIZES.has(dibSize)) return false;
	if (buf.length < 14 + dibSize || pixelOffset < 14 + dibSize || pixelOffset > buf.length) return false;
	const planes = dibSize === 12 ? buf.readUInt16LE(22) : buf.length >= 28 ? buf.readUInt16LE(26) : 0;
	return planes === 1;
}

export function detectSupportedRasterMagic(buf: Buffer): SupportedRasterMime | null {
	const base = detectRasterMagic(buf);
	if (base) return base;
	return isValidBmpHeader(buf) ? "image/bmp" : null;
}

function readWebpDimensions(buf: Buffer): { width: number; height: number } | undefined {
	if (buf.length < 30) return undefined;
	const chunk = buf.subarray(12, 16).toString("ascii");
	if (chunk === "VP8X") {
		const w = 1 + (buf[24] ?? 0) + ((buf[25] ?? 0) << 8) + ((buf[26] ?? 0) << 16);
		const h = 1 + (buf[27] ?? 0) + ((buf[28] ?? 0) << 8) + ((buf[29] ?? 0) << 16);
		return validRasterDims(w, h);
	}
	if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
		return validRasterDims(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff);
	}
	if (chunk === "VP8L" && buf[20] === 0x2f) {
		const bits = buf.readUInt32LE(21);
		return validRasterDims((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
	}
	return undefined;
}

function readBmpDimensions(buf: Buffer): { width: number; height: number } | undefined {
	if (!isValidBmpHeader(buf)) return undefined;
	const dibSize = buf.readUInt32LE(14);
	if (dibSize === 12) return validRasterDims(buf.readUInt16LE(18), buf.readUInt16LE(20));
	const width = buf.readInt32LE(18);
	const rawHeight = buf.readInt32LE(22);
	if (rawHeight === -2_147_483_648) return undefined;
	return validRasterDims(width, Math.abs(rawHeight));
}

export function readSupportedRasterDimensions(
	buf: Buffer,
	mime: SupportedRasterMime,
): { width: number; height: number } | undefined {
	if (
		mime === "image/png" &&
		buf.length >= 33 &&
		buf.readUInt32BE(8) === 13 &&
		buf.subarray(12, 16).toString("ascii") === "IHDR"
	) {
		return validRasterDims(buf.readUInt32BE(16), buf.readUInt32BE(20));
	}
	if (mime === "image/gif" && buf.length >= 10) {
		return validRasterDims(buf.readUInt16LE(6), buf.readUInt16LE(8));
	}
	if (mime === "image/bmp") return readBmpDimensions(buf);
	if (mime === "image/webp") return readWebpDimensions(buf);
	if (mime === "image/jpeg") {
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
				return validRasterDims(buf.readUInt16BE(i + 5), buf.readUInt16BE(i + 3));
			}
			i += len;
		}
	}
	return undefined;
}

export const MIME_EXT: Record<SupportedRasterMime, string> = {
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/bmp": ".bmp",
	"image/png": ".png",
};

export const WIN32_IMAGE_SCRIPT =
	"$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing; $src=[System.Drawing.Image]::FromFile($env:DRONE_CROP_IN); try { $x=[int]$env:DRONE_CROP_X; $y=[int]$env:DRONE_CROP_Y; $w=[int]$env:DRONE_CROP_W; $h=[int]$env:DRONE_CROP_H; $m=[int]$env:DRONE_MAX_EDGE; $ow=$w; $oh=$h; if ($m -gt 0 -and [Math]::Max($w,$h) -gt $m) { $s=$m/[double][Math]::Max($w,$h); $ow=[Math]::Max(1,[int][Math]::Round($w*$s)); $oh=[Math]::Max(1,[int][Math]::Round($h*$s)) }; $b=[System.Drawing.Bitmap]::new($ow, $oh); try { $g=[System.Drawing.Graphics]::FromImage($b); try { $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $g.DrawImage($src, [System.Drawing.Rectangle]::new(0, 0, $ow, $oh), [System.Drawing.Rectangle]::new($x, $y, $w, $h), [System.Drawing.GraphicsUnit]::Pixel) } finally { $g.Dispose() }; if ($env:DRONE_OUT_FMT -eq 'jpeg') { $f=[System.Drawing.Imaging.ImageFormat]::Jpeg } else { $f=[System.Drawing.Imaging.ImageFormat]::Png }; $b.Save($env:DRONE_CROP_OUT, $f) } finally { $b.Dispose() } } finally { $src.Dispose() }";

const WIN32_SAFE_ENV_KEYS = [
	"SystemRoot",
	"SystemDrive",
	"WINDIR",
	"OS",
	"TEMP",
	"TMP",
	"PATH",
	"PATHEXT",
	"PSModulePath",
	"COMSPEC",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"ProgramData",
	"ProgramFiles",
	"CommonProgramFiles",
] as const;

export function buildWin32CropEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of WIN32_SAFE_ENV_KEYS) {
		const val = process.env[key];
		if (val !== undefined) env[key] = val;
	}
	return { ...env, ...extra };
}

export function resolvePowerShellExe(): string {
	const sysRoot = process.platform === "win32" ? process.env.SystemRoot?.trim() : undefined;
	return sysRoot
		? join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		: "powershell.exe";
}

export type CropExecFn = (
	file: string,
	args: readonly string[],
	options?: { readonly env?: NodeJS.ProcessEnv; readonly timeout?: number },
) => Promise<void>;

type TransformParams = {
	dir: string;
	inPath: string;
	cropPath: string;
	outPath: string;
	rect: CropRect;
	srcDims: { width: number; height: number };
	maxEdge: number;
	outFmt: "png" | "jpeg";
	platform: "darwin" | "win32";
	runExec: CropExecFn;
	fullImage: boolean;
	timeoutMs: number;
};

async function execDarwinTransform(p: TransformParams): Promise<string> {
	const env = { PATH: "/usr/bin:/bin", TMPDIR: p.dir };
	const runSips = (args: string[]) => p.runExec("/usr/bin/sips", args, { timeout: p.timeoutMs, env });
	if (p.fullImage) {
		const resize = p.maxEdge > 0 && Math.max(p.srcDims.width, p.srcDims.height) > p.maxEdge;
		await runSips([
			...(resize ? ["-Z", String(p.maxEdge)] : []),
			"-s",
			"format",
			p.outFmt,
			p.inPath,
			"--out",
			p.outPath,
		]);
		return p.outPath;
	}
	// macOS sips triggers zero-offset bugs at both top-left (0,0) and bottom-left (x=0, y+h=srcH); pad +2px and offset (+1,+1).
	let srcForCrop = p.inPath;
	let offY = p.rect.y;
	let offX = p.rect.x;
	if (p.rect.x === 0 && (p.rect.y === 0 || p.rect.y + p.rect.height >= p.srcDims.height)) {
		srcForCrop = join(p.dir, "pad.png");
		await runSips([
			"--padToHeightWidth",
			String(p.srcDims.height + 2),
			String(p.srcDims.width + 2),
			"-s",
			"format",
			"png",
			p.inPath,
			"--out",
			srcForCrop,
		]);
		offY = p.rect.y + 1;
		offX = p.rect.x + 1;
	}
	await runSips([
		"--cropOffset",
		String(offY),
		String(offX),
		"--cropToHeightWidth",
		String(p.rect.height),
		String(p.rect.width),
		"-s",
		"format",
		p.outFmt,
		srcForCrop,
		"--out",
		p.cropPath,
	]);
	if (p.maxEdge > 0 && Math.max(p.rect.width, p.rect.height) > p.maxEdge) {
		await runSips(["-Z", String(p.maxEdge), "-s", "format", p.outFmt, p.cropPath, "--out", p.outPath]);
		return p.outPath;
	}
	return p.cropPath;
}

export async function execPlatformTransform(p: TransformParams): Promise<string> {
	if (p.platform === "darwin") return execDarwinTransform(p);
	await p.runExec(resolvePowerShellExe(), ["-NoProfile", "-NonInteractive", "-Command", WIN32_IMAGE_SCRIPT], {
		timeout: p.timeoutMs,
		env: buildWin32CropEnv({
			DRONE_CROP_IN: p.inPath,
			DRONE_CROP_OUT: p.outPath,
			DRONE_CROP_X: String(p.rect.x),
			DRONE_CROP_Y: String(p.rect.y),
			DRONE_CROP_W: String(p.rect.width),
			DRONE_CROP_H: String(p.rect.height),
			DRONE_MAX_EDGE: String(p.maxEdge),
			DRONE_OUT_FMT: p.outFmt,
		}),
	});
	return p.outPath;
}

export function isValidTransformParams(r: CropRect, maxEdge: number): boolean {
	const vals = [r.x, r.y, r.width, r.height, maxEdge];
	return (
		vals.every(Number.isSafeInteger) && r.x >= 0 && r.y >= 0 && r.width >= 1 && r.height >= 1 && maxEdge >= 0
	);
}

export function computeCropRect(
	anchor: ArtifactCommentAnchor,
	imgWidth: number,
	imgHeight: number,
): { readonly crop: CropRect; readonly exactRegion?: CropRect; readonly maxEdge: number } | null {
	if (
		!validRasterDims(imgWidth, imgHeight) ||
		typeof anchor.x !== "number" ||
		typeof anchor.y !== "number" ||
		!Number.isFinite(anchor.x) ||
		!Number.isFinite(anchor.y) ||
		anchor.x < 0 ||
		anchor.x > 1 ||
		anchor.y < 0 ||
		anchor.y > 1
	) {
		return null;
	}
	if (anchor.kind === "image_region") {
		if (
			typeof anchor.width !== "number" ||
			typeof anchor.height !== "number" ||
			!Number.isFinite(anchor.width) ||
			!Number.isFinite(anchor.height) ||
			anchor.width <= 0 ||
			anchor.width > 1 ||
			anchor.height <= 0 ||
			anchor.height > 1
		) {
			return null;
		}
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
