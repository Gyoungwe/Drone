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
import { getPi } from "../api";

/** 全应用共享的单例 PDF.js Worker 状态（避免模块级 let，杜绝多处各自创建 Worker 泄漏）。 */
const workerState: { port: Worker | null } = { port: null };

export function ensurePdfWorker(): void {
	if (workerState.port || typeof Worker === "undefined") return;
	workerState.port = new PdfWorker();
	GlobalWorkerOptions.workerPort = workerState.port;
}

export function decodePdfData(src: string, requireDataUrlPrefix = false): Uint8Array {
	const comma = src.indexOf(",");
	if (requireDataUrlPrefix && comma < 0) throw new Error("Invalid PDF preview data");
	const encoded = comma >= 0 ? src.slice(comma + 1) : src;
	const binary = atob(encoded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export function loadPdfDocumentFromData(
	src: string,
	requireDataUrlPrefix = false,
): ReturnType<typeof getDocument> {
	ensurePdfWorker();
	return getDocument({ data: decodePdfData(src, requireDataUrlPrefix) });
}

export function normalizePdfPage(page: number): number {
	return Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
}

function cancelRenderTask(task: RenderTask | null): void {
	if (!task) return;
	try {
		task.cancel();
	} catch {
		// ignore already-settled task
	}
}

export function isRenderCancelledError(reason: unknown): boolean {
	return (reason as { name?: string } | null)?.name === "RenderingCancelledException";
}

export function usePdfFileDocument(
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
		let loadedDoc: PDFDocumentProxy | null = null;
		setPdf(null);
		setLoading(true);
		setError(null);
		void Promise.resolve(resolveRoot ? resolveRoot() : null)
			.then((root) => getPi().previewFile(pdfPath, root ?? undefined, false))
			.then((res) => {
				if (cancelled) return;
				if (!res.data) throw new Error(unavailableMsg);
				loadingTask = loadPdfDocumentFromData(res.data);
				return loadingTask.promise;
			})
			.then((document) => {
				if (!document) return;
				if (cancelled) {
					void document.cleanup().catch(() => undefined);
					void loadingTask?.destroy().catch(() => undefined);
					return;
				}
				loadedDoc = document;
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
			if (loadedDoc) void loadedDoc.cleanup().catch(() => undefined);
			if (loadingTask) void loadingTask.destroy().catch(() => undefined);
		};
	}, [pdfPath, resolveRoot, unavailableMsg]);

	return { pdf, loading, error, setError };
}

export function usePdfStageFitWidth(
	stageRef: RefObject<HTMLDivElement | null>,
	pdf: PDFDocumentProxy | null,
	fitWidth: boolean,
	baseWidth: number,
	setScale: (updater: (prev: number) => number) => void,
	renderKey: string | number = 0,
): (naturalWidth: number) => number {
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
	}, [baseWidth, computeFitScale, fitWidth, stageRef, pdf, renderKey, setScale]);

	return computeFitScale;
}

export interface RenderPdfPageArgs<TExtra> {
	pdf: PDFDocumentProxy;
	safePage: number;
	scale: number;
	fitWidth: boolean;
	canvas: HTMLCanvasElement;
	activeTaskRef: RefObject<RenderTask | null>;
	isStale: () => boolean;
	computeFitScale?: (w: number) => number;
	onBaseWidth?: (w: number) => void;
	onScaleSync?: (s: number) => void;
	heightStyle?: "px" | "auto";
	extractExtra?: (
		pdfPage: PDFPageProxy,
		viewport: ReturnType<PDFPageProxy["getViewport"]>,
		canvas: HTMLCanvasElement,
		safePage: number,
	) => Promise<TExtra>;
}

/** 取消并等待上一个 RenderTask 彻底结束后再清空画布绘制新页，彻底消除快速翻页重影。 */
export async function renderPdfPageGhostFree<TExtra = undefined>(
	args: RenderPdfPageArgs<TExtra>,
): Promise<{ width: number; height: number; extra: TExtra } | null> {
	const prevTask = args.activeTaskRef.current;
	if (prevTask) {
		cancelRenderTask(prevTask);
		await prevTask.promise.catch(() => undefined);
		if (args.activeTaskRef.current === prevTask) args.activeTaskRef.current = null;
	}
	if (args.isStale()) return null;
	const pdfPage: PDFPageProxy = await args.pdf.getPage(args.safePage);
	try {
		if (args.isStale()) return null;
		const base = pdfPage.getViewport({ scale: 1 });
		args.onBaseWidth?.(base.width);
		const eff = args.fitWidth && args.computeFitScale ? args.computeFitScale(base.width) : args.scale;
		if (args.fitWidth && Math.abs(eff - args.scale) > 0.02) args.onScaleSync?.(eff);
		const viewport = pdfPage.getViewport({ scale: eff });
		const dpr = window.devicePixelRatio || 1;
		args.canvas.width = Math.floor(viewport.width * dpr);
		args.canvas.height = Math.floor(viewport.height * dpr);
		if (args.canvas.dataset.fitContainer === "true") {
			args.canvas.style.width = "100%";
			args.canvas.style.height = "auto";
		} else {
			args.canvas.style.width = `${viewport.width}px`;
			args.canvas.style.height = args.heightStyle === "auto" ? "auto" : `${viewport.height}px`;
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
		let extra: TExtra;
		try {
			await task.promise;
			if (args.isStale()) return null;
			extra = args.extractExtra
				? await args.extractExtra(pdfPage, viewport, args.canvas, args.safePage)
				: (undefined as TExtra);
		} finally {
			if (args.activeTaskRef.current === task) args.activeTaskRef.current = null;
		}
		if (args.isStale()) return null;
		return { width: viewport.width, height: viewport.height, extra };
	} finally {
		if (typeof pdfPage.cleanup === "function") pdfPage.cleanup();
	}
}

export function useGhostFreePdfPageRender<TExtra>(opts: {
	pdf: PDFDocumentProxy | null;
	page: number;
	scale: number;
	fitWidth: boolean;
	canvasRef: RefObject<HTMLCanvasElement | null>;
	renderKey?: string | number;
	initialExtra: TExtra;
	computeFitScale?: (w: number) => number;
	onBaseWidth?: (w: number) => void;
	onScaleSync?: (s: number) => void;
	onError: (msg: string) => void;
	heightStyle?: "px" | "auto";
	extractExtra?: RenderPdfPageArgs<TExtra>["extractExtra"];
}) {
	const { pdf, page, scale, fitWidth, canvasRef, renderKey = 0, initialExtra, heightStyle } = opts;
	const [pageSize, setPageSize] = useState({ width: 612, height: 792 });
	const [extra, setExtra] = useState<TExtra>(initialExtra);
	const [rendering, setRendering] = useState(false);
	const activeTaskRef = useRef<RenderTask | null>(null);
	const renderChainRef = useRef<Promise<void>>(Promise.resolve());
	const genRef = useRef(0);
	const latestRef = useRef(opts);
	latestRef.current = opts;

	useEffect(() => {
		void renderKey;
		const canvas = canvasRef.current;
		if (!pdf || !canvas) {
			setRendering(false);
			return;
		}
		const gen = ++genRef.current;
		const safePage = Math.min(Math.max(1, page), Math.max(1, pdf.numPages));
		setRendering(true);
		setExtra(latestRef.current.initialExtra);
		cancelRenderTask(activeTaskRef.current);
		const run = async () => {
			if (genRef.current !== gen || !canvasRef.current) return;
			const cur = latestRef.current;
			const res = await renderPdfPageGhostFree({
				pdf,
				safePage,
				scale,
				fitWidth,
				canvas,
				activeTaskRef,
				isStale: () => genRef.current !== gen || !canvasRef.current,
				computeFitScale: cur.computeFitScale,
				onBaseWidth: cur.onBaseWidth,
				onScaleSync: cur.onScaleSync,
				heightStyle,
				extractExtra: cur.extractExtra,
			});
			if (!res || genRef.current !== gen) return;
			setPageSize({ width: res.width, height: res.height });
			setExtra(res.extra);
			setRendering(false);
		};
		renderChainRef.current = renderChainRef.current
			.catch(() => undefined)
			.then(run)
			.catch((reason: unknown) => {
				if (genRef.current === gen) {
					setRendering(false);
					if (!isRenderCancelledError(reason)) {
						latestRef.current.onError(reason instanceof Error ? reason.message : String(reason));
					}
				}
			});
		return () => {
			genRef.current += 1;
			cancelRenderTask(activeTaskRef.current);
		};
	}, [pdf, page, scale, fitWidth, canvasRef, renderKey, heightStyle]);

	return { pageSize, extra, rendering };
}

export interface ExtractedPdfTextSpan {
	key: string;
	str: string;
	left: number;
	top: number;
	fontSize: number;
	height: number;
	width: number;
	fontName?: string;
	isBold: boolean;
	isItalic: boolean;
}

/** 从 PDF 页面提取带坐标与字重/斜体元数据的文本 span 列表（供知识库与文献阅读器共用）。 */
export async function extractPdfTextSpans(
	pdfPage: PDFPageProxy,
	viewport: ReturnType<PDFPageProxy["getViewport"]>,
): Promise<ExtractedPdfTextSpan[]> {
	const content = await pdfPage.getTextContent();
	const styles = (content as { styles?: Record<string, { fontFamily?: string }> }).styles ?? {};
	const spans: ExtractedPdfTextSpan[] = [];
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
