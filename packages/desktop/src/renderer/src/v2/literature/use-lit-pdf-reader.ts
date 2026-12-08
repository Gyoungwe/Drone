import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { type RefObject, useCallback, useEffect, useState } from "react";
import {
	extractPdfTextSpans,
	normalizePdfPage,
	useGhostFreePdfPageRender,
	usePdfFileDocument,
	usePdfStageFitWidth,
} from "../../lib/pdf-engine";
import { cropFiguresFromCanvas, extractPdfFigureRegions, type PdfFigureCrop } from "./pdf-figure-crops";
import type { LitPdfTextSpan } from "./pdf-layout-blocks";

interface LitPageExtra {
	spans: LitPdfTextSpan[];
	figures: PdfFigureCrop[];
}

const EMPTY_EXTRA: LitPageExtra = { spans: [], figures: [] };
/** 自动适应宽度时的最小可读缩放比例，避免窄窗默认缩到 49% 无法阅读；用户手动缩小不受此限制。 */
export const MIN_LIT_PDF_AUTO_SCALE = 0.8;

async function extractLitPageExtra(
	pdfPage: PDFPageProxy,
	viewport: ReturnType<PDFPageProxy["getViewport"]>,
	canvas: HTMLCanvasElement,
	safePage: number,
): Promise<LitPageExtra> {
	const [spans, figureRegions] = await Promise.all([
		extractPdfTextSpans(pdfPage, viewport),
		extractPdfFigureRegions(pdfPage, viewport),
	]);
	return { spans, figures: cropFiguresFromCanvas(canvas, figureRegions, safePage) };
}

/** 取消并等待上一个 RenderTask 彻底结束后再清空画布并渲染新页，防止并发绘制产生重影。 */
export function useGhostFreePdfRender(opts: {
	pdf: PDFDocumentProxy | null;
	page: number;
	scale: number;
	fitWidth: boolean;
	canvasRef: RefObject<HTMLCanvasElement | null>;
	renderKey?: string | number;
	computeFitScale: (w: number) => number;
	onBaseWidth: (w: number) => void;
	onScaleSync: (s: number) => void;
	onError: (msg: string) => void;
}) {
	const { pageSize, extra, rendering } = useGhostFreePdfPageRender({
		...opts,
		initialExtra: EMPTY_EXTRA,
		extractExtra: extractLitPageExtra,
	});
	return { pageSize, spans: extra.spans, figures: extra.figures, rendering };
}

export function useLitPdfReaderState(
	pdfPath: string,
	resolveRoot: (() => Promise<string | null>) | undefined,
	unavailableMsg: string,
	stageRef: RefObject<HTMLDivElement | null>,
	canvasRef: RefObject<HTMLCanvasElement | null>,
	initialPage = 1,
	renderKey: string | number = 0,
) {
	const [page, setPage] = useState(() => normalizePdfPage(initialPage));
	const [scale, setScale] = useState(1);
	const [fitWidth, setFitWidth] = useState(true);
	const [baseWidth, setBaseWidth] = useState(612);

	useEffect(() => {
		void pdfPath;
		setPage(normalizePdfPage(initialPage));
	}, [pdfPath, initialPage]);

	const { pdf, loading, error, setError } = usePdfFileDocument(pdfPath, resolveRoot, unavailableMsg);
	const setAutoScale = useCallback((updater: (prev: number) => number) => {
		setScale((prev) => Math.max(MIN_LIT_PDF_AUTO_SCALE, updater(prev)));
	}, []);
	const rawComputeFitScale = usePdfStageFitWidth(stageRef, pdf, fitWidth, baseWidth, setAutoScale, renderKey);
	const computeFitScale = useCallback(
		(naturalWidth: number) => Math.max(MIN_LIT_PDF_AUTO_SCALE, rawComputeFitScale(naturalWidth)),
		[rawComputeFitScale],
	);

	const render = useGhostFreePdfRender({
		pdf,
		page,
		scale,
		fitWidth,
		canvasRef,
		renderKey,
		computeFitScale,
		onBaseWidth: setBaseWidth,
		onScaleSync: setScale,
		onError: setError,
	});

	const onScale = useCallback((next: number) => {
		setFitWidth(false);
		setScale(next);
	}, []);

	const onFitWidth = useCallback(() => {
		setFitWidth(true);
		setScale(computeFitScale(baseWidth));
	}, [baseWidth, computeFitScale]);

	return { pdf, loading, error, page, setPage, scale, fitWidth, onScale, onFitWidth, ...render };
}
