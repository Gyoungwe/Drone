import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ArtifactCommentAnchor } from "../types";
import {
	applyOrientationToDimensions,
	detectRasterMagic,
	type ExifOrientation,
	isValidBmpHeader,
	isWithinImagePixelBounds,
	MAX_IMAGE_EDGE,
	MAX_IMAGE_PIXELS,
	type RasterDimensions,
	readJpegExifOrientation,
	readRawRasterDimensions,
	resetJpegExifOrientation,
	type SupportedRasterMime,
	sipsOrientationArgs,
} from "./image-exif";

export type { ExifOrientation, RasterDimensions, SupportedRasterMime } from "./image-exif";

export const CROP_MAX_EDGE_REGION = 1280;
export const CROP_MAX_EDGE_PIN = 1024;
export const CROP_MIN_EDGE_PIN = 256;
export const MAX_RASTER_EDGE = MAX_IMAGE_EDGE;
export const MAX_RASTER_PIXELS = MAX_IMAGE_PIXELS;
const PIN_VIEWPORT_RATIO = 0.28;
const REGION_PADDING_RATIO = 0.04;
const DARWIN_TOOL_TIMEOUT_MS = 10_000;
const WIN32_TOOL_TIMEOUT_MS = 25_000;

export interface CropRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export function detectSupportedRasterMagic(buf: Buffer): SupportedRasterMime | null {
	const base = detectRasterMagic(buf);
	if (base) return base;
	return isValidBmpHeader(buf) ? "image/bmp" : null;
}

export function readSupportedRasterDimensions(
	buf: Buffer,
	mime: SupportedRasterMime,
): RasterDimensions | undefined {
	const raw = readRawRasterDimensions(buf, mime);
	if (!raw || !isWithinImagePixelBounds(raw.width, raw.height)) return undefined;
	if (mime === "image/jpeg") {
		const orientation = readJpegExifOrientation(buf);
		const display = applyOrientationToDimensions(raw.width, raw.height, orientation);
		return { width: display.width, height: display.height, orientation };
	}
	return raw;
}

export const MIME_EXT: Record<SupportedRasterMime, string> = {
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/bmp": ".bmp",
	"image/png": ".png",
};

export const WIN32_IMAGE_SCRIPT =
	"$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing; $src=[System.Drawing.Image]::FromFile($env:DRONE_CROP_IN); try { if ($src.PropertyIdList -contains 0x0112) { $pv=$src.GetPropertyItem(0x0112).Value; if ($pv -and $pv.Length -ge 2) { $o=[int][System.BitConverter]::ToUInt16($pv,0); $rf=$null; switch ($o) { 2 { $rf=[System.Drawing.RotateFlipType]::RotateNoneFlipX } 3 { $rf=[System.Drawing.RotateFlipType]::Rotate180FlipNone } 4 { $rf=[System.Drawing.RotateFlipType]::RotateNoneFlipY } 5 { $rf=[System.Drawing.RotateFlipType]::Rotate90FlipX } 6 { $rf=[System.Drawing.RotateFlipType]::Rotate90FlipNone } 7 { $rf=[System.Drawing.RotateFlipType]::Rotate270FlipX } 8 { $rf=[System.Drawing.RotateFlipType]::Rotate270FlipNone } }; if ($rf) { $src.RotateFlip($rf) } }; $src.RemovePropertyItem(0x0112) }; $x=[int]$env:DRONE_CROP_X; $y=[int]$env:DRONE_CROP_Y; $w=[int]$env:DRONE_CROP_W; $h=[int]$env:DRONE_CROP_H; if ($w -le 0 -or $h -le 0) { $x=0; $y=0; $w=$src.Width; $h=$src.Height }; $m=[int]$env:DRONE_MAX_EDGE; $ow=$w; $oh=$h; if ($m -gt 0 -and [Math]::Max($w,$h) -gt $m) { $s=$m/[double][Math]::Max($w,$h); $ow=[Math]::Max(1,[int][Math]::Round($w*$s)); $oh=[Math]::Max(1,[int][Math]::Round($h*$s)) }; $b=[System.Drawing.Bitmap]::new($ow, $oh); try { $g=[System.Drawing.Graphics]::FromImage($b); try { $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $g.DrawImage($src, [System.Drawing.Rectangle]::new(0, 0, $ow, $oh), [System.Drawing.Rectangle]::new($x, $y, $w, $h), [System.Drawing.GraphicsUnit]::Pixel) } finally { $g.Dispose() }; if ($env:DRONE_OUT_FMT -eq 'jpeg') { $f=[System.Drawing.Imaging.ImageFormat]::Jpeg } else { $f=[System.Drawing.Imaging.ImageFormat]::Png }; $b.Save($env:DRONE_CROP_OUT, $f) } finally { $b.Dispose() } } finally { $src.Dispose() }";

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

export function defaultRunExec(
	file: string,
	args: readonly string[],
	options?: { readonly env?: NodeJS.ProcessEnv; readonly timeout?: number },
): Promise<void> {
	return new Promise((res, rej) => {
		const child = execFile(
			file,
			[...args],
			{
				timeout: options?.timeout ?? DARWIN_TOOL_TIMEOUT_MS,
				windowsHide: true,
				...(options?.env ? { env: options.env } : {}),
			},
			(err) => (err ? rej(err) : res()),
		);
		child.stdin?.end();
	});
}

type TransformParams = {
	dir: string;
	inPath: string;
	cropPath: string;
	outPath: string;
	rect: CropRect;
	srcDims: RasterDimensions;
	orientation: ExifOrientation;
	maxEdge: number;
	outFmt: "png" | "jpeg";
	platform: "darwin" | "win32";
	runExec: CropExecFn;
	fullImage: boolean;
	timeoutMs: number;
};

async function execDarwinFullImage(
	p: TransformParams,
	runSips: (args: string[]) => Promise<void>,
	orientArgs: readonly string[],
): Promise<string> {
	const knownEdge = Math.max(p.srcDims.width, p.srcDims.height);
	const resize = p.maxEdge > 0 && (knownEdge === 0 || knownEdge > p.maxEdge);
	if (orientArgs.length > 0 && resize) {
		const orientedPath = join(p.dir, "oriented.png");
		await runSips([...orientArgs, "-s", "format", "png", p.inPath, "--out", orientedPath]);
		await runSips(["-Z", String(p.maxEdge), "-s", "format", p.outFmt, orientedPath, "--out", p.outPath]);
		return p.outPath;
	}
	await runSips([
		...orientArgs,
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

async function execDarwinTransform(p: TransformParams): Promise<string> {
	const env = { PATH: "/usr/bin:/bin", TMPDIR: p.dir };
	const runSips = (args: string[]) => p.runExec("/usr/bin/sips", args, { timeout: p.timeoutMs, env });
	const orientArgs = sipsOrientationArgs(p.orientation);
	if (p.fullImage) return execDarwinFullImage(p, runSips, orientArgs);
	let baseSrc = p.inPath;
	if (orientArgs.length > 0) {
		baseSrc = join(p.dir, "oriented.png");
		await runSips([...orientArgs, "-s", "format", "png", p.inPath, "--out", baseSrc]);
	}
	// macOS sips triggers zero-offset bugs at both top-left (0,0) and bottom-left (x=0, y+h=srcH); pad +2px and offset (+1,+1).
	let srcForCrop = baseSrc;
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
			baseSrc,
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

export interface TransformBufferOptions {
	readonly buf: Buffer;
	readonly mime: SupportedRasterMime;
	readonly srcDims?: RasterDimensions;
	readonly rect?: CropRect;
	readonly maxEdge: number;
	readonly outFmt: "png" | "jpeg";
	readonly fullImage: boolean;
	readonly maxOutputBytes: number;
	readonly platform?: NodeJS.Platform;
	readonly runExec?: CropExecFn;
}

export async function transformRasterBuffer(
	opts: TransformBufferOptions,
): Promise<{ buf: Buffer; mimeType: "image/png" | "image/jpeg"; dims: RasterDimensions } | null> {
	const platform = opts.platform ?? process.platform;
	if (platform !== "darwin" && platform !== "win32") return null;
	if (!opts.srcDims || !isWithinImagePixelBounds(opts.srcDims.width, opts.srcDims.height)) return null;
	const srcDims: RasterDimensions = opts.srcDims;
	const orientation = srcDims.orientation ?? 1;
	const rect: CropRect = opts.rect ?? { x: 0, y: 0, width: srcDims.width, height: srcDims.height };
	if (opts.fullImage) {
		if (!Number.isSafeInteger(opts.maxEdge) || opts.maxEdge < 0) return null;
	} else if (!isValidTransformParams(rect, opts.maxEdge)) {
		return null;
	}
	const dir = resolve(await mkdtemp(join(tmpdir(), "drone-img-")));
	try {
		await chmod(dir, 0o700);
		const ext = opts.outFmt === "jpeg" ? "jpg" : "png";
		const inPath = join(dir, `in${MIME_EXT[opts.mime]}`);
		const cropPath = join(dir, `crop.${ext}`);
		const outPath = join(dir, `out.${ext}`);
		if (inPath.startsWith("-") || cropPath.startsWith("-") || outPath.startsWith("-")) return null;
		const inputBytes =
			platform === "darwin" && opts.mime === "image/jpeg" && orientation !== 1
				? resetJpegExifOrientation(opts.buf)
				: opts.buf;
		await writeFile(inPath, inputBytes, { mode: 0o600 });
		const finalPath = await execPlatformTransform({
			dir,
			inPath,
			cropPath,
			outPath,
			rect,
			srcDims,
			orientation,
			maxEdge: opts.maxEdge,
			outFmt: opts.outFmt,
			platform,
			runExec: opts.runExec ?? defaultRunExec,
			fullImage: opts.fullImage,
			timeoutMs: platform === "win32" ? WIN32_TOOL_TIMEOUT_MS : DARWIN_TOOL_TIMEOUT_MS,
		});
		const outBuf = await readFile(finalPath);
		if (outBuf.length === 0 || outBuf.length > opts.maxOutputBytes) return null;
		const detected = detectRasterMagic(outBuf);
		if (detected !== "image/png" && detected !== "image/jpeg") return null;
		const outDims = readSupportedRasterDimensions(outBuf, detected);
		if (!outDims) return null;
		const reqMax = Math.max(rect.width, rect.height);
		const cap = opts.maxEdge > 0 ? (reqMax > 0 ? Math.min(reqMax, opts.maxEdge) : opts.maxEdge) : reqMax;
		if (cap > 0 && Math.max(outDims.width, outDims.height) > cap + 1) return null;
		return { buf: outBuf, mimeType: detected, dims: outDims };
	} catch {
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

export function computeCropRect(
	anchor: ArtifactCommentAnchor,
	imgWidth: number,
	imgHeight: number,
): { readonly crop: CropRect; readonly exactRegion?: CropRect; readonly maxEdge: number } | null {
	if (
		!isWithinImagePixelBounds(imgWidth, imgHeight) ||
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
