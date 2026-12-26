import { constants } from "node:fs";
import { chmod, lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sanitizeErrorMessage } from "../hardening";
import { MAX_FRAME_BYTES } from "../protocol";
import {
	type HostCallInvoker,
	type LiteraturePageDimension,
	type LiteraturePageMetricsResult,
	type LiteraturePreviewOptions,
	type LiteraturePreviewResult,
	type LiteratureRecord,
	type NshHostContext,
	NshHostError,
} from "../types";
import { openPdfDocument, readPdfBytes, verifyRecordPdfSha } from "./literature-pdf";
import { type ExtractedPageLayout, extractStructuredPageLayout } from "./literature-pdf-layout";
import { readDiskRenderCache, writeDiskRenderCache } from "./literature-render-cache";

interface RenderTier {
	readonly maxEdgePx: number;
	readonly dpi: number;
}

const FAST_RENDER_TIERS: readonly RenderTier[] = [
	{ maxEdgePx: 1100, dpi: 110 },
	{ maxEdgePx: 850, dpi: 96 },
];
const STANDARD_RENDER_TIERS: readonly RenderTier[] = [
	{ maxEdgePx: 1800, dpi: 180 },
	{ maxEdgePx: 1200, dpi: 144 },
];
const HIGH_RENDER_TIERS: readonly RenderTier[] = [
	{ maxEdgePx: 2400, dpi: 220 },
	{ maxEdgePx: 1800, dpi: 180 },
	{ maxEdgePx: 1200, dpi: 144 },
];
const HARD_HTML_LIMIT = 5_000_000;
const HARD_RESPONSE_LIMIT = MAX_FRAME_BYTES - 512 * 1024;
const PREVIEW_CACHE_LIMIT = 48;
const MAX_PREVIEW_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_SINGLE_CACHE_ENTRY_BYTES = 12 * 1024 * 1024;

interface PdfPageLike {
	getViewport(params: { scale: number }): { width: number; height: number; transform: number[] };
	getTextContent(): Promise<{ items: unknown[]; styles?: Record<string, { fontFamily?: string }> }>;
	getOperatorList?: () => Promise<{ fnArray?: readonly number[] }>;
}

interface PreviewCacheEntry {
	value: LiteraturePreviewResult;
	bytes: number;
}

const previewCache = new Map<string, PreviewCacheEntry>();
const previewCacheStats = { bytes: 0 };
const inFlightRenders = new Map<string, Promise<LiteraturePreviewResult>>();
const PAGE_METRICS_CACHE_LIMIT = 64;
const pageMetricsCache = new Map<string, readonly LiteraturePageDimension[]>();

export function clearPreviewPageCache(): void {
	previewCache.clear();
	previewCacheStats.bytes = 0;
	inFlightRenders.clear();
	pageMetricsCache.clear();
}

function estimatePreviewBytes(value: LiteraturePreviewResult): number {
	let total = Buffer.byteLength(value.html) + Buffer.byteLength(value.text ?? "");
	if (value.blocks) {
		for (const block of value.blocks) {
			if (block.text) total += Buffer.byteLength(block.text);
			if (block.imageUrl) total += Buffer.byteLength(block.imageUrl);
		}
	}
	return total;
}

function getCachedPreview(key: string): LiteraturePreviewResult | undefined {
	const hit = previewCache.get(key);
	if (!hit) return undefined;
	previewCache.delete(key);
	previewCache.set(key, hit);
	return hit.value;
}

function setCachedPreview(key: string, value: LiteraturePreviewResult): void {
	const bytes = estimatePreviewBytes(value);
	if (bytes > MAX_SINGLE_CACHE_ENTRY_BYTES) return;
	const existing = previewCache.get(key);
	if (existing) {
		previewCacheStats.bytes -= existing.bytes;
		previewCache.delete(key);
	}
	while (
		previewCache.size >= PREVIEW_CACHE_LIMIT ||
		(previewCache.size > 0 && previewCacheStats.bytes + bytes > MAX_PREVIEW_CACHE_BYTES)
	) {
		const oldestKey = previewCache.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = previewCache.get(oldestKey);
		if (oldest) previewCacheStats.bytes -= oldest.bytes;
		previewCache.delete(oldestKey);
	}
	previewCache.set(key, { value, bytes });
	previewCacheStats.bytes += bytes;
}

function resolveRenderPlan(rawOptions: unknown): { tierKey: string; tiers: readonly RenderTier[] } {
	if (!rawOptions || typeof rawOptions !== "object") {
		return { tierKey: "standard", tiers: STANDARD_RENDER_TIERS };
	}
	const opts = rawOptions as LiteraturePreviewOptions;
	if (typeof opts.dpi === "number" || typeof opts.maxEdgePx === "number") {
		const dpi =
			typeof opts.dpi === "number" && Number.isFinite(opts.dpi)
				? Math.min(300, Math.max(72, Math.round(opts.dpi)))
				: 180;
		const maxEdgePx =
			typeof opts.maxEdgePx === "number" && Number.isFinite(opts.maxEdgePx)
				? Math.min(3200, Math.max(600, Math.round(opts.maxEdgePx)))
				: 1800;
		return {
			tierKey: `custom_${dpi}_${maxEdgePx}`,
			tiers: [
				{ dpi, maxEdgePx },
				{ dpi: Math.min(dpi, 144), maxEdgePx: Math.min(maxEdgePx, 1200) },
			],
		};
	}
	if (opts.quality === "fast") return { tierKey: "fast", tiers: FAST_RENDER_TIERS };
	if (opts.quality === "high") return { tierKey: "high", tiers: HIGH_RENDER_TIERS };
	return { tierKey: "standard", tiers: STANDARD_RENDER_TIERS };
}

export function buildPreviewHtml(image: string, spans: readonly string[]): string {
	return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>
body{position:relative;margin:0;overflow-x:hidden}img{width:100%;display:block;user-select:none;-webkit-user-select:none}
span{position:absolute;color:transparent;white-space:pre;line-height:1;transform-origin:left top}span::selection{background:#a9caff80}
</style><img src="${image}">${spans.join("")}
<script>
function align(){const w=document.body.clientWidth,s=Array.from(document.querySelectorAll("span")),k=s.map(e=>w*Number(e.dataset.width)/e.offsetWidth);s.forEach((e,i)=>{if(Number.isFinite(k[i])&&k[i]>0)e.style.transform="scaleX("+k[i]+")"})}
window.onresize=align;align();
document.onmouseup=()=>{const t=String(getSelection()).trim();if(t)window.nsh.postMessage(t.slice(0,4000))}
</script>`;
}

const EMPTY_LAYOUT: ExtractedPageLayout = { spans: [], text: "", blocks: [], hasFigureCaption: false };

async function extractPageTextLayer(
	data: Buffer,
	pageNumber: number,
): Promise<{ layout: ExtractedPageLayout; knownNumPages?: number }> {
	let task: Awaited<ReturnType<typeof openPdfDocument>>["task"] | undefined;
	try {
		const opened = await openPdfDocument(data);
		task = opened.task;
		const doc = await task.promise;
		if (pageNumber > doc.numPages) throw new NshHostError("INVALID_ARGS", "Page number out of range");
		const page = (await doc.getPage(pageNumber)) as unknown as PdfPageLike & { cleanup(): void };
		try {
			const size = page.getViewport({ scale: 1 });
			const content = await page.getTextContent().catch(() => null);
			const layout = content
				? extractStructuredPageLayout(content, size, opened.pdf.Util?.transform)
				: EMPTY_LAYOUT;
			return { layout, knownNumPages: doc.numPages };
		} finally {
			page.cleanup();
		}
	} catch (err) {
		if (err instanceof NshHostError) throw err;
		return { layout: EMPTY_LAYOUT };
	} finally {
		await task?.destroy().catch(() => undefined);
	}
}

async function readStagedPng(outputDir: string, candidatePath: string): Promise<Buffer | null> {
	const realDir = await realpath(outputDir);
	const resolved = resolve(candidatePath);
	if (dirname(resolved) !== realDir && dirname(resolved) !== resolve(outputDir)) {
		throw new Error("Rendered PNG path escapes staging directory");
	}
	const info = await lstat(resolved);
	if (info.isSymbolicLink() || !info.isFile() || info.size < 1) throw new Error("Invalid rendered PNG file");
	// Raw PNG > HARD_HTML_LIMIT guarantees base64 HTML exceeds HARD_HTML_LIMIT; skip allocation to downgrade tier.
	if (info.size > HARD_HTML_LIMIT) return null;
	const handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const buf = Buffer.alloc(info.size);
		let offset = 0;
		while (offset < buf.length) {
			const { bytesRead } = await handle.read(buf, offset, buf.length - offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== info.size) throw new Error("Incomplete PNG read");
		return buf;
	} finally {
		await handle.close();
	}
}

interface NativePngResult {
	imageUrl: string;
	pageCount: number | undefined;
}

async function renderNativePngTier(
	callHost: HostCallInvoker,
	safePdfPath: string,
	outputDir: string,
	pageNumber: number,
	tier: RenderTier,
): Promise<NativePngResult | null> {
	const raw = await callHost("os.renderPdfPages", [
		{
			path: safePdfPath,
			outputDir,
			pages: [pageNumber],
			format: "png",
			dpi: tier.dpi,
			maxEdgePx: tier.maxEdgePx,
		},
	]);
	if (!raw || typeof raw !== "object") throw new Error("Invalid os.renderPdfPages response");
	const { totalPages, pages } = raw as { totalPages?: unknown; pages?: unknown };
	const pageCount =
		typeof totalPages === "number" && Number.isSafeInteger(totalPages) && totalPages > 0
			? totalPages
			: undefined;
	if (!Array.isArray(pages) || !pages.length) throw new Error("Missing rendered PDF pages");
	if (pageCount && pageNumber > pageCount) throw new NshHostError("INVALID_ARGS", "Page number out of range");
	const entry = pages.find((x) => (x as { page?: unknown } | null)?.page === pageNumber) ?? pages[0];
	const entryPath = (entry as { path?: unknown } | null)?.path;
	const pngPath = typeof entryPath === "string" ? entryPath : join(outputDir, `page-${pageNumber}.png`);
	const png = await readStagedPng(outputDir, pngPath);
	if (!png) return null;
	return {
		imageUrl: `data:image/png;base64,${png.toString("base64")}`,
		pageCount,
	};
}

function assemblePreviewResult(
	nativePng: NativePngResult,
	textResult: { layout: ExtractedPageLayout; knownNumPages?: number },
	pageNumber: number,
): LiteraturePreviewResult | null {
	const pageCount = nativePng.pageCount ?? textResult.knownNumPages;
	if (!pageCount) throw new Error("Missing rendered PDF page count");
	if (pageNumber > pageCount) throw new NshHostError("INVALID_ARGS", "Page number out of range");
	const html = buildPreviewHtml(nativePng.imageUrl, textResult.layout.spans);
	if (Buffer.byteLength(html) > HARD_HTML_LIMIT) return null;
	const blocks = textResult.layout.blocks;
	const result: LiteraturePreviewResult = {
		html,
		pages: pageCount,
		pageCount,
		text: textResult.layout.text,
		...(blocks.length ? { blocks } : {}),
	};
	if (Buffer.byteLength(JSON.stringify(result)) > HARD_RESPONSE_LIMIT) return null;
	return result;
}

async function renderPageFresh(
	callHost: HostCallInvoker,
	data: Buffer,
	safePdfPath: string,
	pageNumber: number,
	tiers: readonly RenderTier[],
): Promise<LiteraturePreviewResult> {
	const outputDir = await mkdtemp(join(tmpdir(), "drone-pdf-"));
	await chmod(outputDir, 0o700);
	try {
		const [firstTier, ...fallbackTiers] = tiers;
		if (!firstTier) throw new NshHostError("INVALID_FILE", "No render tier configured");
		const [textSettled, pngSettled] = await Promise.allSettled([
			extractPageTextLayer(data, pageNumber),
			renderNativePngTier(callHost, safePdfPath, outputDir, pageNumber, firstTier),
		]);
		if (textSettled.status === "rejected") throw textSettled.reason;
		if (pngSettled.status === "rejected") throw pngSettled.reason;
		const textResult = textSettled.value;
		const firstPng = pngSettled.value;
		const firstAssembled = firstPng ? assemblePreviewResult(firstPng, textResult, pageNumber) : null;
		if (firstAssembled) return firstAssembled;
		for (const tier of fallbackTiers) {
			const png = await renderNativePngTier(callHost, safePdfPath, outputDir, pageNumber, tier);
			if (!png) continue;
			const assembled = assemblePreviewResult(png, textResult, pageNumber);
			if (assembled) return assembled;
		}
		throw new NshHostError("INVALID_FILE", "Rendered page exceeds response limit");
	} finally {
		await rm(outputDir, { recursive: true, force: true });
	}
}

export async function previewPage(
	ctx: NshHostContext,
	record: LiteratureRecord,
	number: unknown,
	rawOptions?: unknown,
): Promise<LiteraturePreviewResult> {
	if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
		throw new NshHostError("INVALID_ARGS", "Page number must be a positive integer");
	}
	const verified = await verifyRecordPdfSha(ctx, record);
	const { safePath, sha256 } = verified;
	const { tierKey, tiers } = resolveRenderPlan(rawOptions);
	const cacheKey = `${sha256}:${number}:${tierKey}`;
	const memHit = getCachedPreview(cacheKey);
	if (memHit) return memHit;
	const pending = inFlightRenders.get(cacheKey);
	if (pending) return pending;

	const renderPromise = (async (): Promise<LiteraturePreviewResult> => {
		const diskHit = await readDiskRenderCache(ctx, sha256, number, tierKey);
		if (diskHit) {
			setCachedPreview(cacheKey, diskHit);
			return diskHit;
		}
		if (!ctx.callHost || !safePath) {
			throw new NshHostError("PDF_PARSE_FAILED", "Native PDF renderer is unavailable");
		}
		try {
			const data = verified.data ?? (await readPdfBytes(safePath));
			const result = await renderPageFresh(ctx.callHost, data, safePath, number, tiers);
			setCachedPreview(cacheKey, result);
			await writeDiskRenderCache(ctx, sha256, number, tierKey, result);
			return result;
		} catch (err) {
			if (err instanceof NshHostError) throw err;
			console.error("[nsh-host] literature.previewPage native render failed:", sanitizeErrorMessage(err));
			throw new NshHostError("PDF_PARSE_FAILED", "Failed to render PDF page");
		}
	})();

	inFlightRenders.set(cacheKey, renderPromise);
	try {
		return await renderPromise;
	} finally {
		if (inFlightRenders.get(cacheKey) === renderPromise) {
			inFlightRenders.delete(cacheKey);
		}
	}
}

export async function getPdfPageMetrics(
	ctx: NshHostContext,
	record: LiteratureRecord,
): Promise<LiteraturePageMetricsResult> {
	const verified = await verifyRecordPdfSha(ctx, record);
	const cached = pageMetricsCache.get(verified.sha256);
	if (cached) {
		pageMetricsCache.delete(verified.sha256);
		pageMetricsCache.set(verified.sha256, cached);
		return { paperId: record.id, pageCount: cached.length, pages: cached };
	}
	const data = verified.data ?? (await readPdfBytes(verified.safePath));
	let task: Awaited<ReturnType<typeof openPdfDocument>>["task"] | undefined;
	try {
		const opened = await openPdfDocument(data);
		task = opened.task;
		const doc = await task.promise;
		const pages: LiteraturePageDimension[] = [];
		for (let i = 1; i <= doc.numPages; i += 1) {
			const page = await doc.getPage(i);
			try {
				const vp = page.getViewport({ scale: 1 });
				pages.push({
					page: i,
					width: Math.round(vp.width * 100) / 100,
					height: Math.round(vp.height * 100) / 100,
				});
			} finally {
				page.cleanup();
			}
		}
		if (pageMetricsCache.size >= PAGE_METRICS_CACHE_LIMIT) {
			const oldest = pageMetricsCache.keys().next().value;
			if (oldest !== undefined) pageMetricsCache.delete(oldest);
		}
		pageMetricsCache.set(verified.sha256, pages);
		return { paperId: record.id, pageCount: pages.length, pages };
	} catch (err) {
		if (err instanceof NshHostError) throw err;
		throw new NshHostError("PDF_PARSE_FAILED", "Failed to read PDF page metrics");
	} finally {
		await task?.destroy().catch(() => undefined);
	}
}
