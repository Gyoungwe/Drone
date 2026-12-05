import {
	GlobalWorkerOptions,
	getDocument,
	type PDFDocumentProxy,
	type PDFPageProxy,
	type RenderTask,
	Util,
} from "pdfjs-dist";
import PdfWorker from "pdfjs-dist/build/pdf.worker.mjs?worker";
import { type RefObject, useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";

/** PDF.js worker 管理、文档加载与单页 Canvas + 可选文本层渲染 Hook（workerState 避免模块级 let）。 */

const workerState: { port: Worker | null } = { port: null };

export interface PdfTextSpan {
	key: string;
	str: string;
	left: number;
	top: number;
	fontSize: number;
	width: number;
}

function ensureWorker(): void {
	if (workerState.port || typeof Worker === "undefined") return;
	workerState.port = new PdfWorker();
	GlobalWorkerOptions.workerPort = workerState.port;
}

function decodePdfData(src: string): Uint8Array {
	const comma = src.indexOf(",");
	const encoded = comma >= 0 ? src.slice(comma + 1) : src;
	const binary = atob(encoded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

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

export function usePdfDocument(
	pdfPath: string,
	resolveRoot: (() => Promise<string | null>) | undefined,
	unavailableMsg: string,
) {
	const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		let loadingTask: ReturnType<typeof getDocument> | null = null;
		setPdf(null);
		setLoading(true);
		setError(null);
		void Promise.resolve(resolveRoot ? resolveRoot() : null)
			.then((root) => getPi().previewFile(pdfPath, root ?? undefined, false))
			.then((res) => {
				if (cancelled) return;
				if (!res.data) throw new Error(unavailableMsg);
				ensureWorker();
				loadingTask = getDocument({ data: decodePdfData(res.data) });
				return loadingTask.promise;
			})
			.then((document) => {
				if (!document) return;
				if (cancelled) {
					void document.cleanup().catch(() => undefined);
					return;
				}
				setPdf(document);
				setLoading(false);
			})
			.catch((reason: unknown) => {
				if (!cancelled) {
					setLoading(false);
					setError(reason instanceof Error ? reason.message : String(reason));
				}
			});
		return () => {
			cancelled = true;
			if (loadingTask) void loadingTask.destroy().catch(() => undefined);
		};
	}, [pdfPath, resolveRoot, unavailableMsg]);

	return { pdf, loading, error, setError };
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
	const { pdf, page, scale, fitWidth, canvasRef, computeFitScale, onBaseWidth, onScaleSync, onError } = opts;
	const [pageSize, setPageSize] = useState({ width: 612, height: 792 });
	const [spans, setSpans] = useState<PdfTextSpan[]>([]);
	const [rendering, setRendering] = useState(false);

	useEffect(() => {
		if (!pdf || !canvasRef.current) return;
		let cancelled = false;
		let renderTask: RenderTask | null = null;
		const safePage = Math.min(Math.max(1, page), Math.max(1, pdf.numPages));
		setRendering(true);
		void pdf
			.getPage(safePage)
			.then(async (pdfPage: PDFPageProxy) => {
				if (cancelled || !canvasRef.current) return;
				const base = pdfPage.getViewport({ scale: 1 });
				onBaseWidth(base.width);
				const eff = fitWidth ? computeFitScale(base.width) : scale;
				if (fitWidth && Math.abs(eff - scale) > 0.02) onScaleSync(eff);
				const viewport = pdfPage.getViewport({ scale: eff });
				const dpr = window.devicePixelRatio || 1;
				const canvas = canvasRef.current;
				canvas.width = Math.floor(viewport.width * dpr);
				canvas.height = Math.floor(viewport.height * dpr);
				canvas.style.width = `${viewport.width}px`;
				canvas.style.height = `${viewport.height}px`;
				setPageSize({ width: viewport.width, height: viewport.height });
				const ctx = canvas.getContext("2d");
				if (!ctx) throw new Error("Canvas 2D context is unavailable");
				renderTask = pdfPage.render({
					canvas,
					canvasContext: ctx,
					viewport,
					...(dpr !== 1 ? { transform: [dpr, 0, 0, dpr, 0, 0] } : {}),
				});
				const [textSpans] = await Promise.all([extractTextSpans(pdfPage, viewport), renderTask.promise]);
				if (!cancelled) {
					setSpans(textSpans);
					setRendering(false);
				}
			})
			.catch((reason: unknown) => {
				if (!cancelled && (reason as { name?: string })?.name !== "RenderingCancelledException") {
					setRendering(false);
					onError(reason instanceof Error ? reason.message : String(reason));
				}
			});
		return () => {
			cancelled = true;
			renderTask?.cancel();
		};
	}, [pdf, page, scale, fitWidth, canvasRef, computeFitScale, onBaseWidth, onScaleSync, onError]);

	return { pageSize, spans, rendering };
}

function normalizePage(page: number): number {
	return Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
}

export function usePdfReaderState(
	pdfPath: string,
	resolveRoot: (() => Promise<string | null>) | undefined,
	unavailableMsg: string,
	stageRef: RefObject<HTMLDivElement | null>,
	canvasRef: RefObject<HTMLCanvasElement | null>,
	initialPage = 1,
) {
	const [page, setPage] = useState(() => normalizePage(initialPage));
	const [scale, setScale] = useState(1);
	const [fitWidth, setFitWidth] = useState(true);
	const [baseWidth, setBaseWidth] = useState(612);
	useEffect(() => {
		void pdfPath;
		setPage(normalizePage(initialPage));
	}, [pdfPath, initialPage]);
	const { pdf, loading, error, setError } = usePdfDocument(pdfPath, resolveRoot, unavailableMsg);
	const computeFitScale = useCallback(
		(naturalWidth: number) => {
			const stageWidth = stageRef.current?.clientWidth || 720;
			const usable = Math.max(220, stageWidth - 28);
			return Math.min(2.5, Math.max(0.45, Math.round((usable / naturalWidth) * 100) / 100));
		},
		[stageRef],
	);
	useEffect(() => {
		const el = stageRef.current;
		if (!pdf || !fitWidth || !el || typeof ResizeObserver === "undefined") return;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const observer = new ResizeObserver(() => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				const next = computeFitScale(baseWidth);
				setScale((prev) => (Math.abs(next - prev) > 0.03 ? next : prev));
			}, 80);
		});
		observer.observe(el);
		return () => {
			if (timer) clearTimeout(timer);
			observer.disconnect();
		};
	}, [baseWidth, computeFitScale, fitWidth, stageRef, pdf]);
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
