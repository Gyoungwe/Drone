import { execFile } from "node:child_process";
import { constants, lstatSync } from "node:fs";
import { chmod, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import type {
	WorkspaceImageThumbnail,
	WorkspaceReadImageThumbnailInput,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { type NshHostContext, NshHostError } from "../types";
import { resolveReadFilePath } from "./workspace";

const execFileAsync = promisify(execFile);

const OPEN_RDONLY_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const DEFAULT_MAX_WIDTH = 400;
const MIN_MAX_WIDTH = 64;
const MAX_MAX_WIDTH = 2400;
export const MAX_RASTER_BYTES = 20 * 1024 * 1024;
const MAX_FULL_INLINE_BYTES = 10 * 1024 * 1024;
const MAX_SVG_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;
const SIPS_TIMEOUT_MS = 10_000;

interface CacheEntry {
	readonly value: WorkspaceImageThumbnail;
	readonly bytes: number;
}

const thumbCache = {
	map: new Map<string, CacheEntry>(),
	bytes: 0,
};

export function clearImageThumbnailCache(): void {
	thumbCache.map.clear();
	thumbCache.bytes = 0;
}

function getCached(key: string): WorkspaceImageThumbnail | undefined {
	const hit = thumbCache.map.get(key);
	if (!hit) return undefined;
	thumbCache.map.delete(key);
	thumbCache.map.set(key, hit);
	return hit.value;
}

function putCached(key: string, value: WorkspaceImageThumbnail): void {
	const bytes = Buffer.byteLength(value.dataUrl, "utf8");
	if (bytes > MAX_CACHE_BYTES / 2) return;
	const existing = thumbCache.map.get(key);
	if (existing) {
		thumbCache.bytes -= existing.bytes;
		thumbCache.map.delete(key);
	}
	while (thumbCache.map.size >= MAX_CACHE_ENTRIES || thumbCache.bytes + bytes > MAX_CACHE_BYTES) {
		const oldestKey = thumbCache.map.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = thumbCache.map.get(oldestKey);
		if (oldest) thumbCache.bytes -= oldest.bytes;
		thumbCache.map.delete(oldestKey);
	}
	thumbCache.map.set(key, { value, bytes });
	thumbCache.bytes += bytes;
}

interface ParsedInput {
	readonly path: string;
	readonly cwd?: string;
	readonly maxWidth: number;
}

function parseThumbnailInput(rawInput: unknown, rawCwd?: unknown): ParsedInput {
	const fallbackCwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : undefined;
	let pathVal: unknown = rawInput;
	let cwdVal: string | undefined = fallbackCwd;
	let rawWidth: unknown;
	if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
		const rec = rawInput as Partial<WorkspaceReadImageThumbnailInput>;
		pathVal = rec.path;
		if (typeof rec.cwd === "string" && rec.cwd.trim()) cwdVal = rec.cwd.trim();
		rawWidth = rec.maxWidth;
	}
	if (typeof pathVal !== "string" || !pathVal.trim()) {
		throw new NshHostError("INVALID_PATH", "workspace.readImageThumbnail requires a string path");
	}
	let maxWidth = DEFAULT_MAX_WIDTH;
	if (rawWidth !== undefined) {
		if (typeof rawWidth !== "number" || !Number.isFinite(rawWidth) || rawWidth < 0) {
			throw new NshHostError("INVALID_ARGS", "maxWidth must be a non-negative finite number");
		}
		maxWidth = rawWidth === 0 ? 0 : Math.min(MAX_MAX_WIDTH, Math.max(MIN_MAX_WIDTH, Math.round(rawWidth)));
	}
	return { path: pathVal, cwd: cwdVal, maxWidth };
}

export type RasterMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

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

function readPngDimensions(buf: Buffer): { width: number; height: number } | undefined {
	if (buf.length < 24 || buf.subarray(12, 16).toString("ascii") !== "IHDR") return undefined;
	const width = buf.readUInt32BE(16);
	const height = buf.readUInt32BE(20);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

function readGifDimensions(buf: Buffer): { width: number; height: number } | undefined {
	if (buf.length < 10) return undefined;
	const width = buf.readUInt16LE(6);
	const height = buf.readUInt16LE(8);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

function readJpegDimensions(buf: Buffer): { width: number; height: number } | undefined {
	let i = 2;
	while (i + 8 < buf.length) {
		if (buf[i] !== 0xff) return undefined;
		while (i < buf.length && buf[i] === 0xff) i += 1;
		if (i >= buf.length) return undefined;
		const marker = buf[i];
		i += 1;
		if (marker === undefined || marker === 0xd9 || marker === 0xda) return undefined;
		if (i + 2 > buf.length) return undefined;
		const segLen = buf.readUInt16BE(i);
		if (segLen < 2 || i + segLen > buf.length) return undefined;
		const isSof =
			(marker >= 0xc0 && marker <= 0xc3) ||
			(marker >= 0xc5 && marker <= 0xc7) ||
			(marker >= 0xc9 && marker <= 0xcb) ||
			(marker >= 0xcd && marker <= 0xcf);
		if (isSof && segLen >= 7) {
			const height = buf.readUInt16BE(i + 3);
			const width = buf.readUInt16BE(i + 5);
			return width > 0 && height > 0 ? { width, height } : undefined;
		}
		i += segLen;
	}
	return undefined;
}

function readRasterDimensions(buf: Buffer, mime: RasterMime): { width: number; height: number } | undefined {
	if (mime === "image/png") return readPngDimensions(buf);
	if (mime === "image/gif") return readGifDimensions(buf);
	if (mime === "image/jpeg") return readJpegDimensions(buf);
	return undefined;
}

const SVG_STRIP_TAGS =
	"script|foreignObject|iframe|object|embed|applet|meta|link|base|animate|animateTransform|animateMotion|set|handler|listener";
const SVG_PAIRED_TAG_RE = new RegExp(
	`<(?:${SVG_STRIP_TAGS})\\b[^>]*>[\\s\\S]*?<\\/(?:${SVG_STRIP_TAGS})\\s*>`,
	"gi",
);
const SVG_OPEN_TAG_RE = new RegExp(`<\\/?(?:${SVG_STRIP_TAGS})\\b[^>]*\\/?>`, "gi");
const SVG_EVENT_ATTR_RE = /(?:[\s/]+)on[a-z0-9_-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi;
const SVG_URI_ATTR_RE =
	/(?:[\s/]+)(?:[a-z0-9_-]+:)?(?:href|src|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/gi;

function decodeHtmlEntities(raw: string): string {
	return raw
		.replaceAll(/&#(x[0-9a-f]+|\d+);?/gi, (_, body: string) => {
			const cp =
				body[0]?.toLowerCase() === "x" ? Number.parseInt(body.slice(1), 16) : Number.parseInt(body, 10);
			return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
		})
		.replaceAll(/&colon;/gi, ":");
}

function isSafeSvgHref(rawValue: string): boolean {
	return /^#[A-Za-z0-9_.:-]+$/.test(decodeHtmlEntities(rawValue).replaceAll(/[\s\p{Cc}]+/gu, ""));
}

function sanitizeSvgCss(css: string): string {
	return css
		.replaceAll(/@import\b[^;]*(?:;|$)/gi, "")
		.replaceAll(/expression\s*\([^)]*\)/gi, "")
		.replaceAll(/url\s*\(\s*([^)]*)\)/gi, (m, inner: string) =>
			isSafeSvgHref(inner.trim().replaceAll(/^["']|["']$/g, "")) ? m : "none",
		);
}

function sanitizeSvg(raw: string): string {
	let out = raw;
	for (let pass = 0; pass < 6; pass += 1) {
		const prev = out;
		out = out
			.replaceAll(/<!DOCTYPE\b[^[>]*(?:\[[\s\S]*?\])?\s*>/gi, "")
			.replaceAll(/<!ENTITY\b[^>]*>/gi, "")
			.replaceAll(SVG_PAIRED_TAG_RE, "")
			.replaceAll(SVG_OPEN_TAG_RE, "")
			.replaceAll(SVG_EVENT_ATTR_RE, " ")
			.replaceAll(SVG_URI_ATTR_RE, (m, dq?: string, sq?: string, bare?: string) =>
				isSafeSvgHref(dq ?? sq ?? bare ?? "") ? m : " ",
			)
			.replaceAll(
				/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi,
				(_, css: string) => `<style>${sanitizeSvgCss(css)}</style>`,
			)
			.replaceAll(
				/(?:[\s/]+)style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
				(_, dq?: string, sq?: string) => ` style="${sanitizeSvgCss(dq ?? sq ?? "").replaceAll('"', "'")}"`,
			);
		if (out === prev) break;
	}
	return out;
}

function looksLikeSvg(buf: Buffer): boolean {
	if (buf.includes(0)) return false;
	const head = buf
		.subarray(0, Math.min(buf.length, 2048))
		.toString("utf8")
		.replace(/^\uFEFF/, "");
	const stripped = head
		.replace(/<\?xml[^>]*\?>/i, "")
		.replaceAll(/<!--[\s\S]*?-->/g, "")
		.replace(/<!DOCTYPE\b[^[>]*(?:\[[\s\S]*?\])?\s*>/i, "")
		.trimStart();
	return /^<svg(?:\s|>|\/)/i.test(stripped);
}

export async function openVerifiedRegularImage(
	safePath: string,
	maxBytesOverride?: number,
): Promise<{
	buf: Buffer;
	mtimeMs: number;
	size: number;
}> {
	const beforeStat = lstatSync(safePath, { bigint: true, throwIfNoEntry: false });
	if (!beforeStat || beforeStat.isSymbolicLink() || !beforeStat.isFile()) {
		throw new NshHostError("INVALID_FILE", "Target image must be a regular non-symlink file");
	}
	const isSvgExt = extname(safePath).toLowerCase() === ".svg";
	const maxAllowed = maxBytesOverride ?? (isSvgExt ? MAX_SVG_BYTES : MAX_RASTER_BYTES);
	if (beforeStat.size > BigInt(maxAllowed)) {
		throw new NshHostError("INVALID_FILE", "Image exceeds maximum allowed file size");
	}
	const handle = await open(safePath, OPEN_RDONLY_FLAGS);
	try {
		const fdStat = await handle.stat({ bigint: true });
		if (
			!fdStat.isFile() ||
			fdStat.dev !== beforeStat.dev ||
			fdStat.ino !== beforeStat.ino ||
			fdStat.size > BigInt(maxAllowed)
		) {
			throw new NshHostError("INVALID_FILE", "Target image changed or exceeds size limit");
		}
		const buf = await handle.readFile();
		if (buf.byteLength > maxAllowed) {
			throw new NshHostError("INVALID_FILE", "Target image exceeds maximum allowed file size");
		}
		return { buf, mtimeMs: Number(fdStat.mtimeMs), size: buf.byteLength };
	} finally {
		await handle.close();
	}
}

async function resizeWithSips(
	buf: Buffer,
	mime: RasterMime,
	maxWidth: number,
): Promise<{ buf: Buffer; mime: RasterMime; dims?: { width: number; height: number } } | null> {
	if (process.platform !== "darwin") return null;
	const inExt =
		mime === "image/jpeg" ? ".jpg" : mime === "image/gif" ? ".gif" : mime === "image/webp" ? ".webp" : ".png";
	const outFmt = mime === "image/jpeg" ? "jpeg" : "png";
	const outMime: RasterMime = outFmt === "jpeg" ? "image/jpeg" : "image/png";
	const dir = await mkdtemp(join(tmpdir(), "drone-thumb-"));
	try {
		await chmod(dir, 0o700);
		const inPath = join(dir, `in${inExt}`);
		const outPath = join(dir, `out.${outFmt === "jpeg" ? "jpg" : "png"}`);
		await writeFile(inPath, buf, { mode: 0o600 });
		await execFileAsync(
			"/usr/bin/sips",
			["-Z", String(maxWidth), "-s", "format", outFmt, inPath, "--out", outPath],
			{
				timeout: SIPS_TIMEOUT_MS,
			},
		);
		const outBuf = await readFile(outPath);
		if (outBuf.length === 0 || outBuf.length > MAX_FULL_INLINE_BYTES) return null;
		const detected = detectRasterMagic(outBuf);
		if (!detected) return null;
		return { buf: outBuf, mime: outMime, dims: readRasterDimensions(outBuf, detected) };
	} catch {
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** Reads a workspace/Vault image safely and returns a bounded (optionally resized) data URL thumbnail. */
export async function readWorkspaceImageThumbnail(
	ctx: NshHostContext,
	rawInput: unknown,
	rawCwd?: unknown,
): Promise<WorkspaceImageThumbnail> {
	const { path: rawPath, cwd, maxWidth } = parseThumbnailInput(rawInput, rawCwd);
	const safePath = await resolveReadFilePath(ctx, rawPath, cwd);
	const { buf, mtimeMs, size } = await openVerifiedRegularImage(safePath);
	const cacheKey = `${safePath}\0${mtimeMs}\0${size}\0${maxWidth}`;
	const cached = getCached(cacheKey);
	if (cached) return cached;

	const isSvgExt = extname(safePath).toLowerCase() === ".svg";
	if (isSvgExt) {
		if (!looksLikeSvg(buf)) {
			throw new NshHostError("INVALID_FILE", "File is not a valid SVG image");
		}
		const cleanSvg = sanitizeSvg(buf.toString("utf8"));
		const result: WorkspaceImageThumbnail = {
			path: safePath,
			mimeType: "image/svg+xml",
			dataUrl: `data:image/svg+xml;base64,${Buffer.from(cleanSvg, "utf8").toString("base64")}`,
			originalBytes: size,
			isThumbnail: false,
		};
		putCached(cacheKey, result);
		return result;
	}

	const mime = detectRasterMagic(buf);
	if (!mime) {
		throw new NshHostError("INVALID_FILE", "Unsupported or invalid image magic bytes");
	}
	const origDims = readRasterDimensions(buf, mime);
	const needsResize = maxWidth > 0 && (!origDims || Math.max(origDims.width, origDims.height) > maxWidth);
	if (needsResize) {
		const resized = await resizeWithSips(buf, mime, maxWidth);
		if (resized) {
			const result: WorkspaceImageThumbnail = {
				path: safePath,
				mimeType: resized.mime,
				dataUrl: `data:${resized.mime};base64,${resized.buf.toString("base64")}`,
				...(resized.dims ? { width: resized.dims.width, height: resized.dims.height } : {}),
				originalBytes: size,
				isThumbnail: true,
			};
			putCached(cacheKey, result);
			return result;
		}
	}

	if (buf.byteLength > MAX_FULL_INLINE_BYTES) {
		throw new NshHostError("INVALID_FILE", "Image exceeds maximum inline preview size (10 MiB)");
	}
	const result: WorkspaceImageThumbnail = {
		path: safePath,
		mimeType: mime,
		dataUrl: `data:${mime};base64,${buf.toString("base64")}`,
		...(origDims ? { width: origDims.width, height: origDims.height } : {}),
		originalBytes: size,
		isThumbnail: false,
	};
	putCached(cacheKey, result);
	return result;
}
