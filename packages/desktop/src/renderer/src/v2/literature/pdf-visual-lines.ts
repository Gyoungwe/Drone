import type { PdfTextSpan } from "../knowledge/use-pdf-reader";

export interface LitPdfTextSpan extends PdfTextSpan {
	height?: number;
	fontName?: string;
	isBold?: boolean;
	isItalic?: boolean;
}

export interface RawParagraph {
	text: string;
	left: number;
	right: number;
	top: number;
	bottom: number;
	fontSize: number;
	isBold: boolean;
}

export interface VisualLine extends RawParagraph {
	zone: "left" | "right" | "full";
}

function makeVisualLine(spans: readonly LitPdfTextSpan[], pageWidth: number): VisualLine {
	let text = "";
	let left = Number.POSITIVE_INFINITY;
	let right = 0;
	let top = Number.POSITIVE_INFINITY;
	let bottom = 0;
	let weightedSize = 0;
	let totalChars = 0;
	let boldChars = 0;
	let prevRight = -1;

	for (const s of spans) {
		const len = s.str.trim().length || 1;
		const w = Math.max(s.width, s.fontSize * 0.4 * s.str.length);
		const h = Math.max(s.fontSize, s.height ?? s.fontSize);
		if (
			prevRight >= 0 &&
			s.left - prevRight > s.fontSize * 0.14 &&
			!text.endsWith(" ") &&
			!s.str.startsWith(" ")
		) {
			text += " ";
		}
		text += s.str;
		left = Math.min(left, s.left);
		right = Math.max(right, s.left + w);
		top = Math.min(top, s.top);
		bottom = Math.max(bottom, s.top + h);
		weightedSize += s.fontSize * len;
		totalChars += len;
		if (s.isBold) boldChars += len;
		prevRight = s.left + w;
	}
	const mid = pageWidth * 0.5;
	const tol = pageWidth * 0.03;
	const zone: VisualLine["zone"] = right <= mid + tol ? "left" : left >= mid - tol ? "right" : "full";
	return {
		text: text.replaceAll(/\s+/g, " ").trim(),
		left,
		right,
		top,
		bottom,
		fontSize: totalChars > 0 ? weightedSize / totalChars : 11,
		isBold: totalChars > 0 && boldChars / totalChars >= 0.55,
		zone,
	};
}

export function buildVisualLines(spans: readonly LitPdfTextSpan[], pageWidth: number): VisualLine[] {
	const sorted = spans.toSorted((a, b) => (Math.abs(a.top - b.top) > 3 ? a.top - b.top : a.left - b.left));
	const bands: LitPdfTextSpan[][] = [];
	for (const span of sorted) {
		const lastBand = bands.at(-1);
		const anchor = lastBand?.[0];
		const tol = anchor ? Math.max(3, Math.min(span.fontSize, anchor.fontSize) * 0.45) : 0;
		if (lastBand && anchor && Math.abs(span.top - anchor.top) <= tol) lastBand.push(span);
		else bands.push([span]);
	}
	const lines: VisualLine[] = [];
	const gutterGap = Math.max(24, pageWidth * 0.045);
	for (const band of bands) {
		band.sort((a, b) => a.left - b.left);
		let seg: LitPdfTextSpan[] = [];
		let segRight = -1;
		for (const span of band) {
			const gap = segRight >= 0 ? span.left - segRight : 0;
			if (seg.length > 0 && gap > gutterGap && segRight < pageWidth * 0.56 && span.left > pageWidth * 0.44) {
				lines.push(makeVisualLine(seg, pageWidth));
				seg = [];
			}
			seg.push(span);
			const w = Math.max(span.width, span.fontSize * 0.4 * span.str.length);
			segRight = Math.max(segRight, span.left + w);
		}
		if (seg.length > 0) lines.push(makeVisualLine(seg, pageWidth));
	}
	return lines.filter((l) => l.text.length > 0);
}

export function orderLinesForReading(lines: readonly VisualLine[]): VisualLine[] {
	const leftLines = lines.filter((l) => l.zone === "left");
	const rightLines = lines.filter((l) => l.zone === "right");
	let overlapCount = 0;
	for (const l of leftLines) {
		if (rightLines.some((r) => Math.abs(r.top - l.top) < Math.max(l.fontSize, r.fontSize) * 1.8)) {
			overlapCount++;
		}
	}
	if (leftLines.length < 3 || rightLines.length < 3 || overlapCount < 2) {
		return lines.toSorted((a, b) => (Math.abs(a.top - b.top) > 4 ? a.top - b.top : a.left - b.left));
	}
	const ordered: VisualLine[] = [];
	let curLeft: VisualLine[] = [];
	let curRight: VisualLine[] = [];
	const flushCols = () => {
		ordered.push(...curLeft.toSorted((a, b) => a.top - b.top));
		ordered.push(...curRight.toSorted((a, b) => a.top - b.top));
		curLeft = [];
		curRight = [];
	};
	for (const line of lines.toSorted((a, b) => a.top - b.top)) {
		if (line.zone === "full") {
			flushCols();
			ordered.push(line);
		} else if (line.zone === "left") curLeft.push(line);
		else curRight.push(line);
	}
	flushCols();
	return ordered;
}

export function computeBodyFontSize(lines: readonly VisualLine[]): number {
	const buckets = new Map<number, number>();
	for (const l of lines) {
		const rounded = Math.round(l.fontSize * 2) / 2;
		buckets.set(rounded, (buckets.get(rounded) ?? 0) + l.text.length);
	}
	let bestSize = 11;
	let bestWeight = -1;
	for (const [size, weight] of buckets) {
		if (weight > bestWeight) [bestSize, bestWeight] = [size, weight];
	}
	return bestSize;
}

export function joinLinesText(prev: string, next: string): string {
	return /[A-Za-z]-$/.test(prev) && /^[a-z]/.test(next) ? `${prev.slice(0, -1)}${next}` : `${prev} ${next}`;
}
