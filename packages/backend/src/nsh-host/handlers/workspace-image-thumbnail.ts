import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import type {
	WorkspaceImageThumbnail,
	WorkspaceReadImageThumbnailInput,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { type NshHostContext, NshHostError } from "../types";
import {
	type CropExecFn,
	readSupportedRasterDimensions,
	transformRasterBuffer,
} from "./artifact-comment-image-meta";
import { authorizeAttachmentThumbnailPath, parseAttachmentThumbnailInput } from "./attachment-thumbnail-auth";
import { detectRasterMagic, exceedsImagePixelLimit, type RasterMime } from "./image-exif";
import { looksLikeSvg, sanitizeSvg } from "./svg-sanitize";
import { resolveReadFilePath } from "./workspace";

export { detectRasterMagic, type RasterMime } from "./image-exif";

const OPEN_RDONLY_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const DEFAULT_MAX_WIDTH = 400;
const MIN_MAX_WIDTH = 64;
const MAX_MAX_WIDTH = 2400;
export const MAX_RASTER_BYTES = 20 * 1024 * 1024;
const MAX_FULL_INLINE_BYTES = 10 * 1024 * 1024;
const MAX_SVG_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;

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

export async function openVerifiedRegularImage(
	safePath: string,
	maxBytesOverride?: number,
): Promise<{
	buf: Buffer;
	mtimeMs: number;
	mtimeNs: bigint;
	ino: bigint;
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
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(safePath, OPEN_RDONLY_FLAGS);
	} catch {
		throw new NshHostError("INVALID_FILE", "Target image cannot be opened safely");
	}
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
		return {
			buf,
			mtimeMs: Number(fdStat.mtimeMs),
			mtimeNs: fdStat.mtimeNs,
			ino: fdStat.ino,
			size: buf.byteLength,
		};
	} finally {
		await handle.close();
	}
}

export interface ThumbnailTransformOptions {
	readonly platform?: NodeJS.Platform;
	readonly runExec?: CropExecFn;
}

function buildSvgThumbnail(safePath: string, buf: Buffer, size: number): WorkspaceImageThumbnail {
	if (!looksLikeSvg(buf)) {
		throw new NshHostError("INVALID_FILE", "File is not a valid SVG image");
	}
	const cleanSvg = sanitizeSvg(buf.toString("utf8"));
	return {
		path: safePath,
		mimeType: "image/svg+xml",
		dataUrl: `data:image/svg+xml;base64,${Buffer.from(cleanSvg, "utf8").toString("base64")}`,
		originalBytes: size,
		isThumbnail: false,
	};
}

async function renderVerifiedImageThumbnail(
	safePath: string,
	maxWidth: number,
	options?: ThumbnailTransformOptions,
): Promise<WorkspaceImageThumbnail> {
	const { buf, mtimeNs, ino, size } = await openVerifiedRegularImage(safePath);
	const cacheKey = `${safePath}\0${mtimeNs}\0${ino}\0${size}\0${maxWidth}`;
	const cached = options ? undefined : getCached(cacheKey);
	if (cached) return cached;

	if (extname(safePath).toLowerCase() === ".svg") {
		const result = buildSvgThumbnail(safePath, buf, size);
		if (!options) putCached(cacheKey, result);
		return result;
	}
	const mime = detectRasterMagic(buf);
	if (!mime) throw new NshHostError("INVALID_FILE", "Unsupported or invalid image magic bytes");
	if (exceedsImagePixelLimit(buf, mime)) {
		throw new NshHostError("INVALID_FILE", "Image dimensions exceed maximum allowed pixel limit (100MP)");
	}
	const origDims = readSupportedRasterDimensions(buf, mime);
	if (!origDims) {
		throw new NshHostError("INVALID_FILE", "Image dimensions could not be verified safely");
	}
	const needsOrient = mime === "image/jpeg" && (origDims.orientation ?? 1) !== 1;
	const needsResize = maxWidth > 0 && Math.max(origDims.width, origDims.height) > maxWidth;
	if (needsResize || needsOrient) {
		const transformed = await transformRasterBuffer({
			buf,
			mime,
			srcDims: origDims,
			maxEdge: needsResize ? maxWidth : 0,
			outFmt: mime === "image/jpeg" ? "jpeg" : "png",
			fullImage: true,
			maxOutputBytes: MAX_FULL_INLINE_BYTES,
			platform: options?.platform,
			runExec: options?.runExec,
		});
		if (transformed) {
			const outMime: RasterMime = transformed.mimeType;
			const result: WorkspaceImageThumbnail = {
				path: safePath,
				mimeType: outMime,
				dataUrl: `data:${outMime};base64,${transformed.buf.toString("base64")}`,
				width: transformed.dims.width,
				height: transformed.dims.height,
				originalBytes: size,
				isThumbnail: needsResize,
			};
			if (!options) putCached(cacheKey, result);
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
	if (!options) putCached(cacheKey, result);
	return result;
}

/** Reads a workspace/Vault image safely and returns a bounded (optionally resized & EXIF-oriented) data URL thumbnail. */
export async function readWorkspaceImageThumbnail(
	ctx: NshHostContext,
	rawInput: unknown,
	rawCwd?: unknown,
	options?: ThumbnailTransformOptions,
): Promise<WorkspaceImageThumbnail> {
	const { path: rawPath, cwd, maxWidth } = parseThumbnailInput(rawInput, rawCwd);
	const safePath = await resolveReadFilePath(ctx, rawPath, cwd);
	return renderVerifiedImageThumbnail(safePath, maxWidth, options);
}

/**
 * Reads an authorized attachment image (selected in session, inside workspace/Vault, or
 * referenced by a historical user message) and returns a bounded EXIF-oriented thumbnail.
 */
export async function readAttachmentImageThumbnail(
	ctx: NshHostContext,
	rawInput: unknown,
	options?: ThumbnailTransformOptions,
): Promise<WorkspaceImageThumbnail> {
	const parsed = parseAttachmentThumbnailInput(rawInput);
	const safePath = await authorizeAttachmentThumbnailPath(ctx, parsed);
	try {
		return await renderVerifiedImageThumbnail(safePath, parsed.maxWidth, options);
	} catch (error) {
		if (error instanceof NshHostError) throw error;
		throw new NshHostError("ATTACHMENT_UNREADABLE", "Attachment is not available");
	}
}
