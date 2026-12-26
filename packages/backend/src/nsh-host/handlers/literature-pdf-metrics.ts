import {
	type LiteraturePageDimension,
	type LiteraturePageMetricsResult,
	type LiteratureRecord,
	type NshHostContext,
	NshHostError,
} from "../types";
import { openPdfDocument, readPdfBytes, verifyRecordPdfSha } from "./literature-pdf";

export const MAX_METRICS_PAGES = 2_000;
const PAGE_METRICS_CACHE_LIMIT = 64;
const pageMetricsCache = new Map<string, readonly LiteraturePageDimension[]>();
const inFlightPageMetrics = new Map<string, Promise<readonly LiteraturePageDimension[]>>();

export function clearPdfPageMetricsCache(): void {
	pageMetricsCache.clear();
	inFlightPageMetrics.clear();
}

export function deletePdfPageMetricsForSha(sha256: string): void {
	pageMetricsCache.delete(sha256.toLowerCase());
}

async function extractAllPageDimensions(data: Buffer): Promise<readonly LiteraturePageDimension[]> {
	let task: Awaited<ReturnType<typeof openPdfDocument>>["task"] | undefined;
	try {
		const opened = await openPdfDocument(data);
		task = opened.task;
		const doc = await task.promise;
		if (doc.numPages > MAX_METRICS_PAGES) {
			throw new NshHostError(
				"INVALID_FILE",
				`PDF exceeds maximum ${MAX_METRICS_PAGES} pages supported for page metrics`,
			);
		}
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
		return pages;
	} catch (err) {
		if (err instanceof NshHostError) throw err;
		throw new NshHostError("PDF_PARSE_FAILED", "Failed to read PDF page metrics");
	} finally {
		await task?.destroy().catch(() => undefined);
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
	const pending = inFlightPageMetrics.get(verified.sha256);
	if (pending) {
		const pages = await pending;
		return { paperId: record.id, pageCount: pages.length, pages };
	}
	const loadPromise = (async (): Promise<readonly LiteraturePageDimension[]> => {
		const data = verified.data ?? (await readPdfBytes(verified.safePath));
		const pages = await extractAllPageDimensions(data);
		if (pageMetricsCache.size >= PAGE_METRICS_CACHE_LIMIT) {
			const oldest = pageMetricsCache.keys().next().value;
			if (oldest !== undefined) pageMetricsCache.delete(oldest);
		}
		pageMetricsCache.set(verified.sha256, pages);
		return pages;
	})();
	inFlightPageMetrics.set(verified.sha256, loadPromise);
	try {
		const pages = await loadPromise;
		return { paperId: record.id, pageCount: pages.length, pages };
	} finally {
		if (inFlightPageMetrics.get(verified.sha256) === loadPromise) {
			inFlightPageMetrics.delete(verified.sha256);
		}
	}
}
