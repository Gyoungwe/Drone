import { OPS, type PDFPageProxy, Util } from "pdfjs-dist";

export interface PdfBlockBBox {
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface PdfFigureCrop {
	id: string;
	bbox: PdfBlockBBox;
	imageDataUrl: string;
}

interface RawRect {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

const IMAGE_OPS = new Set<number>([
	OPS.paintImageXObject,
	OPS.paintInlineImageXObject,
	OPS.paintImageXObjectRepeat,
	OPS.paintImageMaskXObject,
]);

function mergeOverlappingRects(rects: readonly RawRect[], pad: number): RawRect[] {
	const merged = rects.map((r) => ({ ...r }));
	let changed = true;
	while (changed) {
		changed = false;
		for (let i = 0; i < merged.length && !changed; i++) {
			for (let j = i + 1; j < merged.length; j++) {
				const a = merged[i];
				const b = merged[j];
				if (!a || !b) continue;
				const hit =
					a.left - pad <= b.right &&
					a.right + pad >= b.left &&
					a.top - pad <= b.bottom &&
					a.bottom + pad >= b.top;
				if (!hit) continue;
				a.left = Math.min(a.left, b.left);
				a.top = Math.min(a.top, b.top);
				a.right = Math.max(a.right, b.right);
				a.bottom = Math.max(a.bottom, b.bottom);
				merged.splice(j, 1);
				changed = true;
				break;
			}
		}
	}
	return merged;
}

function projectUnitSquare(
	viewportTransform: number[],
	ctm: number[],
	vw: number,
	vh: number,
): RawRect | null {
	const m = Util.transform(viewportTransform, ctm);
	const x0 = m[4] ?? 0;
	const y0 = m[5] ?? 0;
	const xs = [x0, (m[0] ?? 0) + x0, (m[2] ?? 0) + x0, (m[0] ?? 0) + (m[2] ?? 0) + x0];
	const ys = [y0, (m[1] ?? 0) + y0, (m[3] ?? 0) + y0, (m[1] ?? 0) + (m[3] ?? 0) + y0];
	const left = Math.max(0, Math.min(...xs));
	const right = Math.min(vw, Math.max(...xs));
	const top = Math.max(0, Math.min(...ys));
	const bottom = Math.min(vh, Math.max(...ys));
	const w = right - left;
	const h = bottom - top;
	if (!Number.isFinite(w) || !Number.isFinite(h)) return null;
	if (w < 36 || h < 28 || (w > vw * 0.92 && h > vh * 0.92)) return null;
	return { left, top, right, bottom };
}

/** 从 pdf.js OperatorList 提取当前页嵌入图像/图表的归一化边界框。 */
export async function extractPdfFigureRegions(
	pdfPage: PDFPageProxy,
	viewport: { width: number; height: number; transform: number[] },
): Promise<PdfBlockBBox[]> {
	if (typeof pdfPage.getOperatorList !== "function" || viewport.width <= 0 || viewport.height <= 0) {
		return [];
	}
	try {
		const opList = await pdfPage.getOperatorList();
		const stack: number[][] = [];
		let ctm: number[] = [1, 0, 0, 1, 0, 0];
		const rawRects: RawRect[] = [];
		for (let i = 0; i < opList.fnArray.length; i++) {
			const fn = opList.fnArray[i];
			const args = opList.argsArray[i];
			if (fn === OPS.save) {
				stack.push([...ctm]);
			} else if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) {
				ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
			} else if (fn === OPS.paintFormXObjectBegin) {
				stack.push([...ctm]);
				const formMatrix = Array.isArray(args) ? args[0] : undefined;
				if (Array.isArray(formMatrix) && formMatrix.length >= 6 && formMatrix.every(Number.isFinite)) {
					ctm = Util.transform(ctm, formMatrix as number[]);
				}
			} else if (
				fn === OPS.transform &&
				Array.isArray(args) &&
				args.length >= 6 &&
				args.every(Number.isFinite)
			) {
				ctm = Util.transform(ctm, args as number[]);
			} else if (fn !== undefined && IMAGE_OPS.has(fn)) {
				const rect = projectUnitSquare(viewport.transform, ctm, viewport.width, viewport.height);
				if (rect) rawRects.push(rect);
			}
		}
		return mergeOverlappingRects(rawRects, 10)
			.filter((r) => {
				const w = r.right - r.left;
				const h = r.bottom - r.top;
				return !(w > viewport.width * 0.92 && h > viewport.height * 0.92);
			})
			.toSorted((a, b) => a.top - b.top)
			.map((r) => ({
				left: r.left / viewport.width,
				top: r.top / viewport.height,
				width: (r.right - r.left) / viewport.width,
				height: (r.bottom - r.top) / viewport.height,
			}));
	} catch {
		return [];
	}
}

/** 从已渲染的 PDF Canvas 中按归一化区域裁切高清图块，返回 DataURL 列表。 */
export function cropFiguresFromCanvas(
	canvas: HTMLCanvasElement,
	regions: readonly PdfBlockBBox[],
	page: number,
): PdfFigureCrop[] {
	if (regions.length === 0 || canvas.width <= 0 || canvas.height <= 0 || typeof document === "undefined") {
		return [];
	}
	const crops: PdfFigureCrop[] = [];
	for (let i = 0; i < regions.length; i++) {
		const region = regions[i];
		if (!region) continue;
		if (
			!Number.isFinite(region.left) ||
			!Number.isFinite(region.top) ||
			!Number.isFinite(region.width) ||
			!Number.isFinite(region.height)
		) {
			continue;
		}
		const sx = Math.max(0, Math.floor(region.left * canvas.width));
		const sy = Math.max(0, Math.floor(region.top * canvas.height));
		const sw = Math.min(canvas.width - sx, Math.ceil(region.width * canvas.width));
		const sh = Math.min(canvas.height - sy, Math.ceil(region.height * canvas.height));
		if (!Number.isFinite(sw) || !Number.isFinite(sh) || sw < 24 || sh < 20) continue;
		const ratio = Math.min(1, 1200 / Math.max(sw, sh));
		const off = document.createElement("canvas");
		off.width = Math.max(1, Math.round(sw * ratio));
		off.height = Math.max(1, Math.round(sh * ratio));
		const ctx = off.getContext("2d");
		if (!ctx) continue;
		ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, off.width, off.height);
		try {
			const dataUrl = off.toDataURL("image/png");
			if (dataUrl && dataUrl !== "data:,") {
				crops.push({ id: `p${page}-fig-${i}`, bbox: region, imageDataUrl: dataUrl });
			}
		} catch {
			// skip tainted canvas
		}
	}
	return crops;
}
