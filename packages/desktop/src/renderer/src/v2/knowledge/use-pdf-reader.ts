import { type PDFDocumentProxy, type PDFPageProxy, Util } from "pdfjs-dist";
import { type RefObject, useEffect, useState } from "react";
import {
	normalizePdfPage,
	useGhostFreePdfPageRender,
	usePdfFileDocument,
	usePdfStageFitWidth,
} from "../../lib/pdf-engine";

export interface PdfTextSpan {
	key: string;
	str: string;
	left: number;
	top: number;
	fontSize: number;
	width: number;
}

const EMPTY_SPANS: PdfTextSpan[] = [];

async function extractTextSpans(
	pdfPage: PDFPageProxy,
	viewport: ReturnType<PDFPageProxy["getViewport"]>,
): Promise<PdfTextSpan[]> {
	const content = await pdfPage.getTextContent();
	const spans: PdfTextSpan[] = [];
	content.items.forEach((item, idx) => {
		if (!("str" in item) || !item.str.trim()) return;
		const tx = Util.transform(viewport.transform, item.transform);
		const fontSize = Math.max(8, Math.hypot(tx[2] ?? 0, tx[3] ?? 0));
		spans.push({
			key: `${idx}:${item.str.slice(0, 12)}`,
			str: item.str,
			left: tx[4] ?? 0,
			top: (tx[5] ?? 0) - fontSize,
			fontSize,
			width: Math.max(0, item.width * viewport.scale),
		});
	});
	return spans;
}

export function usePdfPageRender(opts: {
	pdf: PDFDocumentProxy | null;
	page: number;
	scale: number;
	fitWidth: boolean;
	canvasRef: RefObject<HTMLCanvasElement | null>;
	computeFitScale: (w: number) => number;
	onBaseWidth: (w: number) => void;
	onScaleSync: (s: number) => void;
	onError: (msg: string) => void;
}) {
	const {
		pageSize,
		extra: spans,
		rendering,
	} = useGhostFreePdfPageRender({
		...opts,
		initialExtra: EMPTY_SPANS,
		extractExtra: (pdfPage, viewport) => extractTextSpans(pdfPage, viewport),
	});
	return { pageSize, spans, rendering };
}

export function usePdfReaderState(
	pdfPath: string,
	resolveRoot: (() => Promise<string | null>) | undefined,
	unavailableMsg: string,
	stageRef: RefObject<HTMLDivElement | null>,
	canvasRef: RefObject<HTMLCanvasElement | null>,
	initialPage = 1,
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
	const computeFitScale = usePdfStageFitWidth(stageRef, pdf, fitWidth, baseWidth, setScale);

	const render = usePdfPageRender({
		pdf,
		page,
		scale,
		fitWidth,
		canvasRef,
		computeFitScale,
		onBaseWidth: setBaseWidth,
		onScaleSync: setScale,
		onError: setError,
	});

	const onScale = (next: number) => {
		setFitWidth(false);
		setScale(next);
	};
	const onFitWidth = () => {
		setFitWidth(true);
		setScale(computeFitScale(baseWidth));
	};

	return { pdf, loading, error, page, setPage, scale, fitWidth, onScale, onFitWidth, ...render };
}
