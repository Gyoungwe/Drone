import {
	GlobalWorkerOptions,
	getDocument,
	type PDFDocumentProxy,
	type PDFPageProxy,
	type RenderTask,
	Util,
} from "pdfjs-dist";
import PdfWorker from "pdfjs-dist/build/pdf.worker.mjs?worker";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { cropFiguresFromCanvas, extractPdfFigureRegions, type PdfFigureCrop } from "./pdf-figure-crops";
import type { LitPdfTextSpan } from "./pdf-layout-blocks";

/**
 * 文献专用 PDF 渲染 Hook（根治目录跳页重影）：
 * - 维护活跃 RenderTask 引用与单调递增 generation token；
 * - 切页/缩放前必须先 cancel() 并 await 旧 task.promise 彻底结束；
 * - 立即清空旧 spans，重置 canvas 尺寸并 clearRect 后再绘制新一帧。
 */

const workerState: { port: Worker | null } = { port: null };

export function ensureLitPdfWorker(): void {
	if (workerState.port || typeof Worker === "undefined") return;
	workerState.port = new PdfWorker();
	GlobalWorkerOptions.workerPort = workerState.port;
}

export function decodeLitPdfData(src: string): Uint8Array {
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
): Promise<LitPdfTextSpan[]> {
	const content = await pdfPage.getTextContent();
	const styles = (content as { styles?: Record<string, { fontFamily?: string }> }).styles ?? {};
	const spans: LitPdfTextSpan[] = [];
	content.items.forEach((item, idx) => {
		if (!("str" in item) || !item.str.trim()) return;
		const tx = Util.transform(viewport.transform, item.transform);
		const fontSize = Math.max(8, Math.hypot(tx[2] ?? 0, tx[3] ?? 0));
		const fontName = "fontName" in item && typeof item.fontName === "string" ? item.fontName : undefined;
		const family = fontName ? (styles[fontName]?.fontFamily ?? "") : "";
		const fontMeta = `${fontName ?? ""} ${family}`;
		const rawHeight = "height" in item && typeof item.height === "number" ? item.height * viewport.scale : 0;
		spans.push({
			key: `${idx}:${item.str.slice(0, 12)}`,
			str: item.str,
			left: tx[4] ?? 0,
			top: (tx[5] ?? 0) - fontSize,
			fontSize,
			height: Math.max(fontSize, rawHeight),
			width: Math.max(0, item.width * viewport.scale),
			fontName,
			isBold: /bold|black|heavy|demi|semibold|medi/i.test(fontMeta),
			isItalic: /italic|oblique/i.test(fontMeta),
		});
	});
	return spans;
}

function useLitPdfDocument(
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
				ensureLitPdfWorker();
				loadingTask = getDocument({ data: decodeLitPdfData(res.data) });
				return loadingTask.promise;
			})
			.then((document) => {
				if (!document) return;
				if (cancelled) {
					void document.cleanup().catch(() => undefined);
					void loadingTask?.destroy().catch(() => undefined);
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

function normalizePage(page: number): number {
	return Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
}

async function renderSinglePdfPage(args: {
	pdf: PDFDocumentProxy;
	safePage: number;
	scale: number;
	fitWidth: boolean;
	canvas: HTMLCanvasElement;
	activeTaskRef: RefObject<RenderTask | null>;
	isStale: () => boolean;
	callbacks: {
		computeFitScale: (w: number) => number;
		onBaseWidth: (w: number) => void;
		onScaleSync: (s: number) => void;
	};
}): Promise<{ width: number; height: number; spans: LitPdfTextSpan[]; figures: PdfFigureCrop[] } | null> {
	const prevTask = args.activeTaskRef.current;
	if (prevTask) {
		try {
			prevTask.cancel();
		} catch {
			// ignore already-settled task
		}
		await prevTask.promise.catch(() => undefined);
		if (args.activeTaskRef.current === prevTask) args.activeTaskRef.current = null;
	}
	if (args.isStale()) return null;
	const pdfPage: PDFPageProxy = await args.pdf.getPage(args.safePage);
	if (args.isStale()) return null;
	const base = pdfPage.getViewport({ scale: 1 });
	args.callbacks.onBaseWidth(base.width);
	const eff = args.fitWidth ? args.callbacks.computeFitScale(base.width) : args.scale;
	if (args.fitWidth && Math.abs(eff - args.scale) > 0.02) args.callbacks.onScaleSync(eff);
	const viewport = pdfPage.getViewport({ scale: eff });
	const dpr = window.devicePixelRatio || 1;
	args.canvas.width = Math.floor(viewport.width * dpr);
	args.canvas.height = Math.floor(viewport.height * dpr);
	if (args.canvas.dataset.fitContainer === "true") {
		args.canvas.style.width = "100%";
		args.canvas.style.height = "auto";
	} else {
		args.canvas.style.width = `${viewport.width}px`;
		args.canvas.style.height = `${viewport.height}px`;
	}
	const ctx = args.canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D context is unavailable");
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.clearRect(0, 0, args.canvas.width, args.canvas.height);
	const task = pdfPage.render({
		canvas: args.canvas,
		canvasContext: ctx,
		viewport,
		...(dpr !== 1 ? { transform: [dpr, 0, 0, dpr, 0, 0] } : {}),
	});
	args.activeTaskRef.current = task;
	let spans: LitPdfTextSpan[];
	let figureRegions: Awaited<ReturnType<typeof extractPdfFigureRegions>>;
	try {
		[spans, figureRegions] = await Promise.all([
			extractTextSpans(pdfPage, viewport),
			extractPdfFigureRegions(pdfPage, viewport),
			task.promise,
		]);
	} finally {
		if (args.activeTaskRef.current === task) args.activeTaskRef.current = null;
	}
	if (args.isStale()) return null;
	const figures = cropFiguresFromCanvas(args.canvas, figureRegions, args.safePage);
	return { width: viewport.width, height: viewport.height, spans, figures };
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
	const {
		pdf,
		page,
		scale,
		fitWidth,
		canvasRef,
		renderKey = 0,
		computeFitScale,
		onBaseWidth,
		onScaleSync,
		onError,
	} = opts;
	const [pageSize, setPageSize] = useState({ width: 612, height: 792 });
	const [spans, setSpans] = useState<LitPdfTextSpan[]>([]);
	const [figures, setFigures] = useState<PdfFigureCrop[]>([]);
	const [rendering, setRendering] = useState(false);
	const activeTaskRef = useRef<RenderTask | null>(null);
	const renderChainRef = useRef<Promise<void>>(Promise.resolve());
	const genRef = useRef(0);
	const callbacksRef = useRef({ computeFitScale, onBaseWidth, onScaleSync, onError });
	callbacksRef.current = { computeFitScale, onBaseWidth, onScaleSync, onError };

	useEffect(() => {
		void renderKey;
		const canvas = canvasRef.current;
		if (!pdf || !canvas) return;
		const gen = ++genRef.current;
		const safePage = Math.min(Math.max(1, page), Math.max(1, pdf.numPages));
		setRendering(true);
		setSpans([]);
		setFigures([]);
		try {
			activeTaskRef.current?.cancel();
		} catch {
			// ignore
		}
		const run = async () => {
			if (genRef.current !== gen || !canvasRef.current) return;
			const res = await renderSinglePdfPage({
				pdf,
				safePage,
				scale,
				fitWidth,
				canvas,
				activeTaskRef,
				isStale: () => genRef.current !== gen || !canvasRef.current,
				callbacks: callbacksRef.current,
			});
			if (!res || genRef.current !== gen) return;
			setPageSize({ width: res.width, height: res.height });
			setSpans(res.spans);
			setFigures(res.figures);
			setRendering(false);
		};
		renderChainRef.current = renderChainRef.current
			.catch(() => undefined)
			.then(run)
			.catch((reason: unknown) => {
				if (genRef.current === gen && (reason as { name?: string })?.name !== "RenderingCancelledException") {
					setRendering(false);
					callbacksRef.current.onError(reason instanceof Error ? reason.message : String(reason));
				}
			});
		return () => {
			genRef.current += 1;
			try {
				activeTaskRef.current?.cancel();
			} catch {
				// ignore
			}
		};
	}, [pdf, page, scale, fitWidth, canvasRef, renderKey]);

	return { pageSize, spans, figures, rendering };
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
	const [page, setPage] = useState(() => normalizePage(initialPage));
	const [scale, setScale] = useState(1);
	const [fitWidth, setFitWidth] = useState(true);
	const [baseWidth, setBaseWidth] = useState(612);

	useEffect(() => {
		void pdfPath;
		setPage(normalizePage(initialPage));
	}, [pdfPath, initialPage]);

	const { pdf, loading, error, setError } = useLitPdfDocument(pdfPath, resolveRoot, unavailableMsg);

	const computeFitScale = useCallback(
		(naturalWidth: number) => {
			const stageWidth = stageRef.current?.clientWidth || 720;
			const usable = Math.max(220, stageWidth - 28);
			return Math.min(2.5, Math.max(0.45, Math.round((usable / naturalWidth) * 100) / 100));
		},
		[stageRef],
	);

	useEffect(() => {
		void renderKey;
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
	}, [baseWidth, computeFitScale, fitWidth, stageRef, pdf, renderKey]);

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
