import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { ImageInput } from "@drone/shared";
import type { ArtifactCommentRef, NshHostContext } from "../types";
import { annotatePngOverview, type OverviewMarker } from "./artifact-comment-image-annotate";
import {
	CROP_MAX_EDGE_PIN,
	CROP_MAX_EDGE_REGION,
	CROP_MIN_EDGE_PIN,
	type CropRect,
	computeCropRect,
	detectSupportedRasterMagic,
	readSupportedRasterDimensions,
	type SupportedRasterMime,
} from "./artifact-comment-image-meta";
import { normalizeArtifactRelativePath } from "./artifact-comment-reanchor";
import { assertPathWithinRoots, publicPath, readOnlyWorkspacePath } from "./workspace";
import { detectRasterMagic, MAX_RASTER_BYTES, openVerifiedRegularImage } from "./workspace-image-thumbnail";

export type { CropRect, SupportedRasterMime };
export {
	CROP_MAX_EDGE_PIN,
	CROP_MAX_EDGE_REGION,
	CROP_MIN_EDGE_PIN,
	computeCropRect,
	detectSupportedRasterMagic,
	readSupportedRasterDimensions,
};

export const MAX_DERIVED_IMAGES_PER_TURN = 6;
export const OVERVIEW_MAX_EDGE = 960;
const MAX_DERIVED_IMAGE_BYTES = 4 * 1024 * 1024;
const TOOL_TIMEOUT_MS = 10_000;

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

export type CropExecFn = (
	file: string,
	args: readonly string[],
	options?: { readonly env?: NodeJS.ProcessEnv; readonly timeout?: number },
) => Promise<void>;

export interface ImageCropOptions {
	readonly maxImages?: number;
	readonly platform?: NodeJS.Platform;
	readonly runExec?: CropExecFn;
}

const WIN32_IMAGE_SCRIPT =
	"Add-Type -AssemblyName System.Drawing; $src=[System.Drawing.Image]::FromFile($env:DRONE_CROP_IN); try { $x=[int]$env:DRONE_CROP_X; $y=[int]$env:DRONE_CROP_Y; $w=[int]$env:DRONE_CROP_W; $h=[int]$env:DRONE_CROP_H; $m=[int]$env:DRONE_MAX_EDGE; $ow=$w; $oh=$h; if ($m -gt 0 -and [Math]::Max($w,$h) -gt $m) { $s=$m/[double][Math]::Max($w,$h); $ow=[Math]::Max(1,[int][Math]::Round($w*$s)); $oh=[Math]::Max(1,[int][Math]::Round($h*$s)) }; $b=New-Object System.Drawing.Bitmap($ow,$oh); try { $g=[System.Drawing.Graphics]::FromImage($b); try { $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $g.DrawImage($src,(New-Object System.Drawing.Rectangle(0,0,$ow,$oh)),(New-Object System.Drawing.Rectangle($x,$y,$w,$h)),[System.Drawing.GraphicsUnit]::Pixel) } finally { $g.Dispose() }; $f=if($env:DRONE_OUT_FMT -eq 'jpeg'){[System.Drawing.Imaging.ImageFormat]::Jpeg}else{[System.Drawing.Imaging.ImageFormat]::Png}; $b.Save($env:DRONE_CROP_OUT,$f) } finally { $b.Dispose() } } finally { $src.Dispose() }";

const MIME_EXT: Record<SupportedRasterMime, string> = {
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/bmp": ".bmp",
	"image/png": ".png",
};

function defaultRunExec(
	file: string,
	args: readonly string[],
	options?: { readonly env?: NodeJS.ProcessEnv; readonly timeout?: number },
): Promise<void> {
	return new Promise((res, rej) => {
		execFile(
			file,
			[...args],
			{ timeout: options?.timeout ?? TOOL_TIMEOUT_MS, ...(options?.env ? { env: options.env } : {}) },
			(err) => (err ? rej(err) : res()),
		);
	});
}

async function runImageTransform(
	srcBuf: Buffer,
	mime: SupportedRasterMime,
	rect: CropRect,
	maxEdge: number,
	outFmt: "png" | "jpeg",
	platform: NodeJS.Platform,
	runExec: CropExecFn,
): Promise<{ buf: Buffer; mimeType: "image/png" | "image/jpeg" } | null> {
	if (platform !== "darwin" && platform !== "win32") return null;
	const dir = await mkdtemp(join(tmpdir(), "drone-crop-"));
	try {
		await chmod(dir, 0o700);
		const inPath = join(dir, `in${MIME_EXT[mime]}`);
		const ext = outFmt === "jpeg" ? "jpg" : "png";
		const cropPath = join(dir, `crop.${ext}`);
		const outPath = join(dir, `out.${ext}`);
		await writeFile(inPath, srcBuf, { mode: 0o600 });
		let finalPath = cropPath;
		if (platform === "darwin") {
			await runExec(
				"/usr/bin/sips",
				[
					"--cropOffset",
					String(rect.y),
					String(rect.x),
					"--cropToHeightWidth",
					String(rect.height),
					String(rect.width),
					"-s",
					"format",
					outFmt,
					inPath,
					"--out",
					cropPath,
				],
				{ timeout: TOOL_TIMEOUT_MS },
			);
			if (maxEdge > 0 && Math.max(rect.width, rect.height) > maxEdge) {
				await runExec(
					"/usr/bin/sips",
					["-Z", String(maxEdge), "-s", "format", outFmt, cropPath, "--out", outPath],
					{ timeout: TOOL_TIMEOUT_MS },
				);
				finalPath = outPath;
			}
		} else {
			await runExec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN32_IMAGE_SCRIPT], {
				timeout: TOOL_TIMEOUT_MS,
				env: {
					...process.env,
					DRONE_CROP_IN: inPath,
					DRONE_CROP_OUT: outPath,
					DRONE_CROP_X: String(rect.x),
					DRONE_CROP_Y: String(rect.y),
					DRONE_CROP_W: String(rect.width),
					DRONE_CROP_H: String(rect.height),
					DRONE_MAX_EDGE: String(maxEdge),
					DRONE_OUT_FMT: outFmt,
				},
			});
			finalPath = outPath;
		}
		const outBuf = await readFile(finalPath);
		if (outBuf.length === 0 || outBuf.length > MAX_DERIVED_IMAGE_BYTES) return null;
		const detected = detectRasterMagic(outBuf);
		return detected === "image/png" || detected === "image/jpeg" ? { buf: outBuf, mimeType: detected } : null;
	} catch {
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

async function loadSafeRasterFile(ctx: NshHostContext, canonCwd: string, relPath: string) {
	const unresolved = resolve(canonCwd, normalizeArtifactRelativePath(relPath));
	if (extname(unresolved).toLowerCase() === ".svg") return null;
	const rawInfo = lstatSync(unresolved, { throwIfNoEntry: false });
	if (!rawInfo || rawInfo.isSymbolicLink() || !rawInfo.isFile()) return null;
	const safePath = await publicPath(ctx, await assertPathWithinRoots(unresolved, [canonCwd]));
	if ((await realpath(safePath).catch(() => "")) !== safePath) return null;
	const { buf } = await openVerifiedRegularImage(safePath, MAX_RASTER_BYTES);
	const mime = detectSupportedRasterMagic(buf);
	if (!mime) return null;
	return { buf, mime, dims: readSupportedRasterDimensions(buf, mime) };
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
	const first = items[0]?.ref.anchor;
	const dims =
		loaded.dims ??
		(first?.imageWidth && first?.imageHeight
			? { width: first.imageWidth, height: first.imageHeight }
			: undefined);
	if (!dims) return;

	const remaining = maxImages - images.length;
	let overviewAttached = false;
	if (remaining >= 2 || (remaining === 1 && items.length > 1)) {
		const overviewRes =
			loaded.mime === "image/png" && Math.max(dims.width, dims.height) <= OVERVIEW_MAX_EDGE
				? { buf: loaded.buf, mimeType: "image/png" as const }
				: await runImageTransform(
						loaded.buf,
						loaded.mime,
						{ x: 0, y: 0, width: dims.width, height: dims.height },
						OVERVIEW_MAX_EDGE,
						"png",
						platform,
						runExec,
					);
		if (overviewRes) {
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
			const annotated = annotatePngOverview(overviewRes.buf, markers) ?? overviewRes.buf;
			if (annotated.length <= MAX_DERIVED_IMAGE_BYTES) {
				images.push({ data: annotated.toString("base64"), mimeType: "image/png" });
				overviewAttached = true;
			}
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
		await processImageFile(ctx, canonCwd, relPath, items, images, byRefId, maxImages, platform, runExec);
	}
	return { images, byRefId };
}
