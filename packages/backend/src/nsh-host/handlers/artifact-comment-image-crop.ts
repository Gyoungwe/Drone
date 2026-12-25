import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { ImageInput } from "@drone/shared";
import type { ArtifactCommentRef, NshHostContext } from "../types";
import {
	annotatePngOverview,
	type OverviewMarker,
	validatePngContainer,
} from "./artifact-comment-image-annotate";
import {
	type CropExecFn,
	type CropRect,
	computeCropRect,
	detectSupportedRasterMagic,
	execPlatformTransform,
	isValidTransformParams,
	MIME_EXT,
	readSupportedRasterDimensions,
	type SupportedRasterMime,
} from "./artifact-comment-image-meta";
import { normalizeArtifactRelativePath } from "./artifact-comment-reanchor";
import { assertPathWithinRoots, publicPath, readOnlyWorkspacePath } from "./workspace";
import { detectRasterMagic, MAX_RASTER_BYTES, openVerifiedRegularImage } from "./workspace-image-thumbnail";

export {
	CROP_MAX_EDGE_PIN,
	CROP_MAX_EDGE_REGION,
	CROP_MIN_EDGE_PIN,
	type CropRect,
	computeCropRect,
	detectSupportedRasterMagic,
	readSupportedRasterDimensions,
	type SupportedRasterMime,
} from "./artifact-comment-image-meta";

export const MAX_DERIVED_IMAGES_PER_TURN = 6;
export const OVERVIEW_MAX_EDGE = 960;
const MAX_DERIVED_IMAGE_BYTES = 4 * 1024 * 1024;
const TOOL_TIMEOUT_MS = 10_000;
const WIN32_TOOL_TIMEOUT_MS = 25_000;

export interface VisualRefContext {
	readonly index: number;
	readonly hasCrop: boolean;
	readonly hasOverview: boolean;
	readonly imageWidth?: number;
	readonly imageHeight?: number;
	readonly regionPixels?: CropRect;
}

export interface CommentVisualContext {
	readonly images: readonly ImageInput[];
	readonly byRefId: ReadonlyMap<string, VisualRefContext>;
}

export type { CropExecFn };

export interface ImageCropOptions {
	readonly maxImages?: number;
	readonly platform?: NodeJS.Platform;
	readonly runExec?: CropExecFn;
}

function defaultRunExec(
	file: string,
	args: readonly string[],
	options?: { readonly env?: NodeJS.ProcessEnv; readonly timeout?: number },
): Promise<void> {
	return new Promise((res, rej) => {
		const child = execFile(
			file,
			[...args],
			{
				timeout: options?.timeout ?? TOOL_TIMEOUT_MS,
				windowsHide: true,
				...(options?.env ? { env: options.env } : {}),
			},
			(err) => (err ? rej(err) : res()),
		);
		child.stdin?.end();
	});
}

async function runImageTransform(
	srcBuf: Buffer,
	mime: SupportedRasterMime,
	rect: CropRect,
	srcDims: { width: number; height: number },
	maxEdge: number,
	outFmt: "png" | "jpeg",
	platform: NodeJS.Platform,
	runExec: CropExecFn,
	fullImage = false,
): Promise<{ buf: Buffer; mimeType: "image/png" | "image/jpeg" } | null> {
	if ((platform !== "darwin" && platform !== "win32") || !isValidTransformParams(rect, maxEdge)) return null;
	const dir = resolve(await mkdtemp(join(tmpdir(), "drone-crop-")));
	try {
		await chmod(dir, 0o700);
		const ext = outFmt === "jpeg" ? "jpg" : "png";
		const inPath = join(dir, `in${MIME_EXT[mime]}`);
		const cropPath = join(dir, `crop.${ext}`);
		const outPath = join(dir, `out.${ext}`);
		if (inPath.startsWith("-") || cropPath.startsWith("-") || outPath.startsWith("-")) return null;
		await writeFile(inPath, srcBuf, { mode: 0o600 });
		const finalPath = await execPlatformTransform({
			dir,
			inPath,
			cropPath,
			outPath,
			rect,
			srcDims,
			maxEdge,
			outFmt,
			platform,
			runExec,
			fullImage,
			timeoutMs: platform === "win32" ? WIN32_TOOL_TIMEOUT_MS : TOOL_TIMEOUT_MS,
		});
		const outBuf = await readFile(finalPath);
		if (outBuf.length === 0 || outBuf.length > MAX_DERIVED_IMAGE_BYTES) return null;
		const detected = detectRasterMagic(outBuf);
		if (detected !== "image/png" && detected !== "image/jpeg") return null;
		const outDims = readSupportedRasterDimensions(outBuf, detected);
		const reqMax = Math.max(rect.width, rect.height);
		const cap = maxEdge > 0 ? Math.min(reqMax, maxEdge) : reqMax;
		if (!outDims || Math.max(outDims.width, outDims.height) > cap + 1) return null;
		return { buf: outBuf, mimeType: detected };
	} catch {
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

async function loadSafeRasterFile(ctx: NshHostContext, canonCwd: string, relPath: string) {
	const normRel = normalizeArtifactRelativePath(relPath);
	let cur = canonCwd;
	let leafInfo: ReturnType<typeof lstatSync> | undefined;
	for (const seg of normRel.split("/")) {
		cur = join(cur, seg);
		leafInfo = lstatSync(cur, { throwIfNoEntry: false });
		if (!leafInfo || leafInfo.isSymbolicLink()) return null;
	}
	const unresolved = resolve(canonCwd, normRel);
	if (extname(unresolved).toLowerCase() === ".svg" || !leafInfo?.isFile()) return null;
	const safePath = await publicPath(ctx, await assertPathWithinRoots(unresolved, [canonCwd]));
	if (extname(safePath).toLowerCase() === ".svg" || (await realpath(safePath).catch(() => "")) !== safePath)
		return null;
	const { buf } = await openVerifiedRegularImage(safePath, MAX_RASTER_BYTES);
	const mime = detectSupportedRasterMagic(buf);
	if (!mime || (mime === "image/png" && !validatePngContainer(buf))) return null;
	const dims = readSupportedRasterDimensions(buf, mime);
	return dims ? { buf, mime, dims } : null;
}

async function processImageFile(
	ctx: NshHostContext,
	canonCwd: string,
	relPath: string,
	items: readonly { ref: ArtifactCommentRef; index: number }[],
	images: ImageInput[],
	byRefId: Map<string, VisualRefContext>,
	maxImages: number,
	platform: NodeJS.Platform,
	runExec: CropExecFn,
): Promise<void> {
	const loaded = await loadSafeRasterFile(ctx, canonCwd, relPath).catch(() => null);
	if (!loaded) return;
	const { dims } = loaded;

	const remaining = maxImages - images.length;
	let overviewAttached = false;
	if (remaining >= 2 || (remaining === 1 && items.length > 1)) {
		const markers: OverviewMarker[] = items
			.filter(({ ref }) => ref.anchor.x !== undefined && ref.anchor.y !== undefined)
			.map(({ ref, index }) => ({
				index,
				kind: ref.anchor.kind as "image_pin" | "image_region",
				x: ref.anchor.x as number,
				y: ref.anchor.y as number,
				width: ref.anchor.width,
				height: ref.anchor.height,
			}));
		let overviewBuf: Buffer | null =
			loaded.mime === "image/png" && Math.max(dims.width, dims.height) <= OVERVIEW_MAX_EDGE
				? annotatePngOverview(loaded.buf, markers)
				: null;
		if (!overviewBuf) {
			const overviewRes = await runImageTransform(
				loaded.buf,
				loaded.mime,
				{ x: 0, y: 0, width: dims.width, height: dims.height },
				dims,
				OVERVIEW_MAX_EDGE,
				"png",
				platform,
				runExec,
				true,
			);
			if (overviewRes) overviewBuf = annotatePngOverview(overviewRes.buf, markers) ?? overviewRes.buf;
		}
		if (overviewBuf && overviewBuf.length <= MAX_DERIVED_IMAGE_BYTES) {
			images.push({ data: overviewBuf.toString("base64"), mimeType: "image/png" });
			overviewAttached = true;
		}
	}

	for (const { ref, index } of items) {
		const plan = computeCropRect(ref.anchor, dims.width, dims.height);
		let hasCrop = false;
		if (plan && images.length < maxImages) {
			const cropped = await runImageTransform(
				loaded.buf,
				loaded.mime,
				plan.crop,
				dims,
				plan.maxEdge,
				loaded.mime === "image/jpeg" ? "jpeg" : "png",
				platform,
				runExec,
			);
			if (cropped) {
				images.push({ data: cropped.buf.toString("base64"), mimeType: cropped.mimeType });
				hasCrop = true;
			}
		}
		byRefId.set(ref.id, {
			index,
			hasCrop,
			hasOverview: overviewAttached,
			imageWidth: dims.width,
			imageHeight: dims.height,
			...(plan?.exactRegion ? { regionPixels: plan.exactRegion } : {}),
		});
	}
}

export async function buildCommentVisualContext(
	ctx: NshHostContext,
	projectCwd: string,
	refs: readonly ArtifactCommentRef[],
	options?: ImageCropOptions,
): Promise<CommentVisualContext> {
	const byRefId = new Map<string, VisualRefContext>();
	const visualRefs = refs.filter((r) => r.anchor.kind === "image_pin" || r.anchor.kind === "image_region");
	if (visualRefs.length === 0) return { images: [], byRefId };

	const maxImages = Math.max(0, options?.maxImages ?? MAX_DERIVED_IMAGES_PER_TURN);
	const platform = options?.platform ?? process.platform;
	const runExec = options?.runExec ?? defaultRunExec;
	const indexed = visualRefs.map((ref, idx) => ({ ref, index: idx + 1 }));
	for (const { ref, index } of indexed) {
		byRefId.set(ref.id, {
			index,
			hasCrop: false,
			hasOverview: false,
			imageWidth: ref.anchor.imageWidth,
			imageHeight: ref.anchor.imageHeight,
		});
	}
	if (maxImages === 0) return { images: [], byRefId };

	const canonCwd = await readOnlyWorkspacePath(ctx, projectCwd).catch(() => "");
	if (!canonCwd) return { images: [], byRefId };

	const byFile = new Map<string, Array<{ ref: ArtifactCommentRef; index: number }>>();
	for (const item of indexed) {
		const bucket = byFile.get(item.ref.relativePath) ?? [];
		bucket.push(item);
		byFile.set(item.ref.relativePath, bucket);
	}
	const images: ImageInput[] = [];
	for (const [relPath, items] of byFile) {
		if (images.length >= maxImages) break;
		await processImageFile(
			ctx,
			canonCwd,
			relPath,
			items,
			images,
			byRefId,
			maxImages,
			platform,
			runExec,
		).catch(() => undefined);
	}
	return { images, byRefId };
}
