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

const NATIVE_RENDER_TIERS = [
	{ maxEdgePx: 1800, dpi: 180 },
	{ maxEdgePx: 1200, dpi: 144 },
] as const;
const HARD_HTML_LIMIT = 5_000_000;
const PREVIEW_CACHE_LIMIT = 12;

interface PdfPageLike {
	getViewport(params: { scale: number }): { width: number; height: number; transform: number[] };
	getTextContent(): Promise<{ items: unknown[] }>;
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

async function extractPageTextLayer(
	data: Buffer,
	pageNumber: number,
): Promise<{ textLayer: TextLayer; knownNumPages?: number }> {
	const empty: TextLayer = { spans: [], text: "" };
	let task: Awaited<ReturnType<typeof openPdfDocument>>["task"] | undefined;
	try {
		const opened = await openPdfDocument(data);
		task = opened.task;
		const doc = await task.promise;
		if (pageNumber > doc.numPages) throw new NshHostError("INVALID_ARGS", "Page number out of range");
		const page = await doc.getPage(pageNumber);
		try {
			const size = page.getViewport({ scale: 1 });
			const textLayer = await extractTextLayer(opened.pdf, page, size).catch(() => empty);
			return { textLayer, knownNumPages: doc.numPages };
		} finally {
			page.cleanup();
		}
	} catch (err) {
		if (err instanceof NshHostError) throw err;
		return { textLayer: empty };
	} finally {
		await task?.destroy().catch(() => undefined);
	}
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

async function renderNativeTier(
	callHost: HostCallInvoker,
	safePdfPath: string,
	outputDir: string,
	pageNumber: number,
	tier: (typeof NATIVE_RENDER_TIERS)[number],
	textLayer: TextLayer,
	knownNumPages?: number,
): Promise<{ html: string; pageCount: number }> {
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
			: knownNumPages;
	if (!pageCount || !Array.isArray(pages) || !pages.length) throw new Error("Missing rendered PDF pages");
	if (pageNumber > pageCount) throw new NshHostError("INVALID_ARGS", "Page number out of range");
	const entry = pages.find((x) => (x as { page?: unknown } | null)?.page === pageNumber) ?? pages[0];
	const entryPath = (entry as { path?: unknown } | null)?.path;
	const pngPath = typeof entryPath === "string" ? entryPath : join(outputDir, `page-${pageNumber}.png`);
	const png = await readStagedPng(outputDir, pngPath);
	return {
		html: buildPreviewHtml(`data:image/png;base64,${png.toString("base64")}`, textLayer.spans),
		pageCount,
	};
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
		for (const tier of NATIVE_RENDER_TIERS) {
			const { html, pageCount } = await renderNativeTier(
				callHost,
				safePdfPath,
				outputDir,
				pageNumber,
				tier,
				textLayer,
				knownNumPages,
			);
			if (Buffer.byteLength(html) <= HARD_HTML_LIMIT) {
				return { html, pages: pageCount, pageCount, text: textLayer.text };
			}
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
): Promise<LiteraturePreviewResult> {
	if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
		throw new NshHostError("INVALID_ARGS", "Page number must be a positive integer");
	}
	const { data, safePath, sha256 } = await readRecordPdfWithPath(ctx, record);
	const cacheKey = `${sha256}:${number}`;
	const cached = getCachedPreview(cacheKey);
	if (cached) return cached;
	const { textLayer, knownNumPages } = await extractPageTextLayer(data, number);
	if (!ctx.callHost || !safePath) {
		throw new NshHostError("PDF_PARSE_FAILED", "Native PDF renderer is unavailable");
	}
	try {
		const result = await renderWithNativeHost(ctx.callHost, safePath, number, textLayer, knownNumPages);
		setCachedPreview(cacheKey, result);
		return result;
	} catch (err) {
		if (err instanceof NshHostError) throw err;
		console.error("[nsh-host] literature.previewPage native render failed:", sanitizeErrorMessage(err));
		throw new NshHostError("PDF_PARSE_FAILED", "Failed to render PDF page");
	}
}
