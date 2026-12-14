import { constants } from "node:fs";
import { chmod, lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sanitizeErrorMessage } from "../hardening";
import {
	type HostCallInvoker,
	type LiteraturePreviewResult,
	type LiteratureRecord,
	type NshHostContext,
	NshHostError,
} from "../types";
import { openPdfDocument, readRecordPdfWithPath } from "./literature-pdf";

const RENDER_TIERS = [
	{ maxEdge: 2000, quality: 0.88 },
	{ maxEdge: 1600, quality: 0.78 },
	{ maxEdge: 1200, quality: 0.68 },
] as const;
const SOFT_HTML_LIMIT = 4_800_000;
const HARD_HTML_LIMIT = 5_000_000;
const PREVIEW_CACHE_LIMIT = 12;

interface CanvasFactoryLike {
	create(width: number, height: number): { canvas: { toDataURL(type: string, quality: number): string } };
}
interface PdfPageLike {
	getViewport(params: { scale: number }): { width: number; height: number; transform: number[] };
	getTextContent(): Promise<{ items: unknown[] }>;
	render(params: { canvas: unknown; viewport: unknown }): { promise: Promise<unknown> };
}
interface TextLayer {
	spans: string[];
	text: string;
}

const previewCache = new Map<string, LiteraturePreviewResult>();

export function clearPreviewPageCache(): void {
	previewCache.clear();
}

function getCachedPreview(key: string): LiteraturePreviewResult | undefined {
	const hit = previewCache.get(key);
	if (!hit) return undefined;
	previewCache.delete(key);
	previewCache.set(key, hit);
	return hit;
}

function setCachedPreview(key: string, value: LiteraturePreviewResult): void {
	if (previewCache.has(key)) previewCache.delete(key);
	else if (previewCache.size >= PREVIEW_CACHE_LIMIT) {
		const oldest = previewCache.keys().next().value;
		if (oldest !== undefined) previewCache.delete(oldest);
	}
	previewCache.set(key, value);
}

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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

async function extractTextLayer(
	pdf: Awaited<ReturnType<typeof openPdfDocument>>["pdf"],
	page: PdfPageLike,
	size: { width: number; height: number; transform: number[] },
): Promise<TextLayer> {
	const content = await page.getTextContent();
	const textParts: string[] = [];
	const spans = content.items.flatMap((raw) => {
		const item = raw as { str?: unknown; transform?: number[]; width?: number };
		if (typeof item.str !== "string" || !item.str.trim() || !Array.isArray(item.transform)) return [];
		textParts.push(item.str);
		const matrix = pdf.Util.transform(size.transform, item.transform);
		const height = Math.hypot(matrix[2] ?? 0, matrix[3] ?? 0);
		const left = (100 * (matrix[4] ?? 0)) / size.width;
		const top = (100 * ((matrix[5] ?? 0) - height * 0.85)) / size.height;
		const width = (typeof item.width === "number" ? item.width : 0) / size.width;
		return [
			`<span data-width="${width}" style="left:${left}%;top:${top}%;font-size:${(100 * height) / size.width}vw">${escapeHtml(item.str)}</span>`,
		];
	});
	return { spans, text: textParts.join(" ") };
}

async function renderAdaptiveJpegHtml(
	page: PdfPageLike,
	factory: CanvasFactoryLike,
	size: { width: number; height: number },
	spans: readonly string[],
): Promise<string> {
	const longestEdge = Math.max(size.width, size.height);
	for (let i = 0; i < RENDER_TIERS.length; i += 1) {
		const tier = RENDER_TIERS[i];
		if (!tier) continue;
		const viewport = page.getViewport({ scale: tier.maxEdge / longestEdge });
		const { canvas } = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
		await page.render({ canvas, viewport }).promise;
		const image = canvas.toDataURL("image/jpeg", tier.quality);
		const html = buildPreviewHtml(image, spans);
		const bytes = Buffer.byteLength(html);
		if (bytes <= SOFT_HTML_LIMIT) return html;
		if (i === RENDER_TIERS.length - 1 && bytes <= HARD_HTML_LIMIT) return html;
	}
	throw new NshHostError("INVALID_FILE", "Rendered page exceeds response limit");
}

async function readStagedPng(outputDir: string, candidatePath: string): Promise<Buffer> {
	const realDir = await realpath(outputDir);
	const resolved = resolve(candidatePath);
	if (dirname(resolved) !== realDir && dirname(resolved) !== resolve(outputDir)) {
		throw new Error("Rendered PNG path escapes staging directory");
	}
	const info = await lstat(resolved);
	if (info.isSymbolicLink() || !info.isFile() || info.size < 1) throw new Error("Invalid rendered PNG file");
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

async function renderWithNativeHost(
	callHost: HostCallInvoker,
	safePdfPath: string,
	pageNumber: number,
	textLayer: TextLayer,
	knownNumPages?: number,
): Promise<LiteraturePreviewResult> {
	const outputDir = await mkdtemp(join(tmpdir(), "drone-pdf-"));
	await chmod(outputDir, 0o700);
	try {
		const raw = await callHost("os.renderPdfPages", [
			{ path: safePdfPath, outputDir, pages: [pageNumber], format: "png", dpi: 180, maxEdgePx: 1800 },
		]);
		if (!raw || typeof raw !== "object") throw new Error("Invalid os.renderPdfPages response");
		const { totalPages, pages } = raw as { totalPages?: unknown; pages?: unknown };
		const pageCount =
			typeof totalPages === "number" && Number.isSafeInteger(totalPages) && totalPages > 0
				? totalPages
				: knownNumPages;
		if (!pageCount || !Array.isArray(pages) || !pages.length) throw new Error("Missing rendered PDF pages");
		if (pageNumber > pageCount) throw new NshHostError("INVALID_ARGS", "Page number out of range");
		const entry = pages.find((x) => (x as { page?: unknown } | null)?.page === pageNumber) ?? pages[0];
		const entryPath = (entry as { path?: unknown } | null)?.path;
		const pngPath = typeof entryPath === "string" ? entryPath : join(outputDir, `page-${pageNumber}.png`);
		const png = await readStagedPng(outputDir, pngPath);
		const html = buildPreviewHtml(`data:image/png;base64,${png.toString("base64")}`, textLayer.spans);
		if (Buffer.byteLength(html) > HARD_HTML_LIMIT)
			throw new NshHostError("INVALID_FILE", "Rendered page exceeds response limit");
		return { html, pages: pageCount, pageCount, text: textLayer.text };
	} finally {
		await rm(outputDir, { recursive: true, force: true });
	}
}

async function fallbackNativePreview(
	ctx: NshHostContext,
	safePath: string,
	pageNumber: number,
	textLayer: TextLayer,
	knownNumPages?: number,
): Promise<LiteraturePreviewResult | null> {
	if (!ctx.callHost || !safePath) return null;
	try {
		return await renderWithNativeHost(ctx.callHost, safePath, pageNumber, textLayer, knownNumPages);
	} catch (nativeErr) {
		if (nativeErr instanceof NshHostError) throw nativeErr;
		console.error(
			"[nsh-host] literature.previewPage native fallback failed:",
			sanitizeErrorMessage(nativeErr),
		);
		return null;
	}
}

export async function previewPage(
	ctx: NshHostContext,
	record: LiteratureRecord,
	number: unknown,
): Promise<LiteraturePreviewResult> {
	if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
		throw new NshHostError("INVALID_ARGS", "Page number must be a positive integer");
	}
	const { data, safePath, sha256 } = await readRecordPdfWithPath(ctx, record);
	const cacheKey = `${sha256}:${number}`;
	const cached = getCachedPreview(cacheKey);
	if (cached) return cached;
	const { pdf, task } = await openPdfDocument(data);
	let textLayer: TextLayer = { spans: [], text: "" };
	let knownNumPages: number | undefined;
	try {
		const doc = await task.promise;
		knownNumPages = doc.numPages;
		if (number > doc.numPages) throw new NshHostError("INVALID_ARGS", "Page number out of range");
		const page = await doc.getPage(number);
		try {
			const size = page.getViewport({ scale: 1 });
			textLayer = await extractTextLayer(pdf, page, size).catch(() => ({ spans: [], text: "" }));
			const html = await renderAdaptiveJpegHtml(
				page,
				doc.canvasFactory as CanvasFactoryLike,
				size,
				textLayer.spans,
			);
			const result = { html, pages: doc.numPages, pageCount: doc.numPages, text: textLayer.text };
			setCachedPreview(cacheKey, result);
			return result;
		} finally {
			page.cleanup();
		}
	} catch (err) {
		if (err instanceof NshHostError) throw err;
		console.error("[nsh-host] literature.previewPage pdfjs render failed:", sanitizeErrorMessage(err));
		const fallback = await fallbackNativePreview(ctx, safePath, number, textLayer, knownNumPages);
		if (fallback) {
			setCachedPreview(cacheKey, fallback);
			return fallback;
		}
		throw new NshHostError("PDF_PARSE_FAILED", "Failed to render PDF page");
	} finally {
		await task.destroy().catch(() => undefined);
	}
}
