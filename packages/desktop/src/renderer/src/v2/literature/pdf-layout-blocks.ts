import type { PdfTextSpan } from "../knowledge/use-pdf-reader";
import type { PdfBlockBBox, PdfFigureCrop } from "./pdf-figure-crops";

export type { PdfBlockBBox, PdfFigureCrop } from "./pdf-figure-crops";

export interface LitPdfTextSpan extends PdfTextSpan {
	height?: number;
	fontName?: string;
	isBold?: boolean;
	isItalic?: boolean;
}

export type ParallelBlockRole =
	| "journal-meta"
	| "article-title"
	| "authors"
	| "section-heading"
	| "figure"
	| "figure-caption"
	| "body";

export interface ParallelBlock {
	id: string;
	index: number;
	sourceText: string;
	isHeading: boolean;
	role: ParallelBlockRole;
	bbox?: PdfBlockBBox;
	imageDataUrl?: string;
}

interface RawParagraph {
	text: string;
	left: number;
	right: number;
	top: number;
	bottom: number;
	fontSize: number;
	isBold: boolean;
}

interface VisualLine extends RawParagraph {
	zone: "left" | "right" | "full";
}

const SECTION_HEADING_RE =
	/^(?:\d+(?:\.\d+)*\.?\s+)?(?:Abstract|Summary|Introduction|Background|Materials?\s+and\s+methods?|Methods?|Experimental(?:\s+procedures)?|Results?(?:\s+and\s+discussion)?|Discussion|Conclusions?|Key\s*words?|Keywords?|Acknowledgm?ents?|References?|Funding|Author\s+contributions?|Conflict\s+of\s+interest|Data\s+availability|Supporting\s+information|摘要|引言|前言|材料与方法|研究方法|方法|结果|结果与讨论|讨论|结论|关键词|致谢|参考文献)\b/i;

const FIGURE_CAPTION_RE = /^(?:Fig(?:ure)?\.?|Table|Supplementary\s+(?:Fig(?:ure)?|Table)|图|表)\s*\d+/i;

const JOURNAL_META_RE =
	/(?:doi:|https?:\/\/doi\.org|issn|vol\.|pp\.\s*\d|received\s|accepted\s|©|copyright|original\s+article|research\s+article|review\s+article|insect\s+science|nature|science|proceedings|journal\s+of)/i;

/** 将 Markdown 正文拆分为 1:1 对照段落块。 */
export function splitMarkdownBlocks(markdown: string): ParallelBlock[] {
	const raw = markdown
		.split(/\n{2,}/)
		.map((chunk) => chunk.trim())
		.filter(Boolean);
	return raw.map((chunk, index) => {
		const match = /^(#{1,6})\s+(.+)$/.exec(chunk);
		const isHeading = Boolean(match);
		const level = match?.[1]?.length ?? 0;
		const clean = match?.[2]?.trim() ?? chunk;
		const role: ParallelBlockRole = isHeading
			? level === 1 && index === 0
				? "article-title"
				: "section-heading"
			: "body";
		return { id: `md-${index}`, index, sourceText: clean, isHeading, role };
	});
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

function buildVisualLines(spans: readonly LitPdfTextSpan[], pageWidth: number): VisualLine[] {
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

function orderLinesForReading(lines: readonly VisualLine[]): VisualLine[] {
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

function computeBodyFontSize(lines: readonly VisualLine[]): number {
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

function joinLinesText(prev: string, next: string): string {
	return /[A-Za-z]-$/.test(prev) && /^[a-z]/.test(next) ? `${prev.slice(0, -1)}${next}` : `${prev} ${next}`;
}

function mergeLinesToRawBlocks(lines: readonly VisualLine[], bodySize: number): RawParagraph[] {
	const blocks: RawParagraph[] = [];
	let cur: RawParagraph | null = null;
	let prev: VisualLine | null = null;
	let colMinLeft = Number.POSITIVE_INFINITY;
	const flush = () => {
		if (cur && cur.text.trim().length >= 2) blocks.push(cur);
		cur = null;
	};
	for (const line of lines) {
		if (!cur || !prev) {
			cur = { ...line };
			prev = line;
			colMinLeft = line.left;
			continue;
		}
		const gap = line.top - prev.bottom;
		const zoneChanged = line.zone !== prev.zone || gap < -prev.fontSize * 0.5;
		colMinLeft = zoneChanged ? line.left : Math.min(colMinLeft, line.left);
		const sizeShift = Math.abs(line.fontSize - prev.fontSize) > Math.max(1.5, bodySize * 0.14);
		const verticalBreak = gap > Math.max(prev.fontSize * 0.65, bodySize * 0.58);
		const headingBreak =
			SECTION_HEADING_RE.test(line.text) ||
			FIGURE_CAPTION_RE.test(line.text) ||
			(prev.isBold !== line.isBold && (prev.text.length < 110 || line.text.length < 110));
		const indentBreak = line.left - colMinLeft > bodySize * 0.95 && /[.!?。！？:;")\]]$/.test(prev.text);
		const wallBreak = cur.text.length > 1800 && /[.!?。！？]$/.test(prev.text);
		if (zoneChanged || sizeShift || verticalBreak || headingBreak || indentBreak || wallBreak) {
			flush();
			cur = { ...line };
		} else {
			cur.text = joinLinesText(cur.text, line.text);
			cur.left = Math.min(cur.left, line.left);
			cur.right = Math.max(cur.right, line.right);
			cur.top = Math.min(cur.top, line.top);
			cur.bottom = Math.max(cur.bottom, line.bottom);
			cur.fontSize = Math.max(cur.fontSize, line.fontSize);
			cur.isBold = cur.isBold && line.isBold;
		}
		prev = line;
	}
	flush();
	return blocks;
}

function classifyRole(
	raw: RawParagraph,
	bbox: PdfBlockBBox,
	bodySize: number,
	maxTopFont: number,
	state: { seenTitle: boolean; seenSection: boolean },
): ParallelBlockRole {
	const text = raw.text;
	if (FIGURE_CAPTION_RE.test(text)) return "figure-caption";
	if (
		bbox.top < 0.12 &&
		text.length < 220 &&
		(raw.fontSize <= bodySize * 0.96 || JOURNAL_META_RE.test(text))
	) {
		return "journal-meta";
	}
	const isTitleFont =
		maxTopFont >= bodySize * 1.24 && raw.fontSize >= Math.max(bodySize * 1.32, maxTopFont * 0.9);
	if (!state.seenTitle && bbox.top < 0.45 && text.length < 320 && isTitleFont) {
		state.seenTitle = true;
		return "article-title";
	}
	if (SECTION_HEADING_RE.test(text) && text.length < 120) {
		state.seenSection = true;
		return "section-heading";
	}
	if (
		state.seenTitle &&
		!state.seenSection &&
		bbox.top < 0.56 &&
		raw.fontSize <= bodySize * 1.15 &&
		text.length < 520
	) {
		return "authors";
	}
	if ((raw.fontSize >= bodySize * 1.12 || raw.isBold) && text.length < 110 && !/[.!?。！？]$/.test(text)) {
		state.seenSection = true;
		return "section-heading";
	}
	return "body";
}

/** 将 PDF spans 与裁切图像合成为保留版式层次的 1:1 对照块列表。 */
export function buildPdfParallelBlocks(
	spans: readonly LitPdfTextSpan[],
	figures: readonly PdfFigureCrop[],
	pageSize: { width: number; height: number },
	page: number,
): ParallelBlock[] {
	const pw = Math.max(1, pageSize.width);
	const ph = Math.max(1, pageSize.height);
	const ordered = orderLinesForReading(buildVisualLines(spans, pw));
	const bodySize = computeBodyFontSize(ordered);
	const rawBlocks = mergeLinesToRawBlocks(ordered, bodySize);
	const maxTopFont = rawBlocks.reduce(
		(acc, b) => (b.top / ph < 0.45 ? Math.max(acc, b.fontSize) : acc),
		bodySize,
	);
	const state = { seenTitle: false, seenSection: false };
	const items: Array<Omit<ParallelBlock, "id" | "index">> = rawBlocks.map((raw) => {
		const left = Math.min(0.98, Math.max(0, Number.isFinite(raw.left) ? raw.left / pw : 0));
		const top = Math.min(0.988, Math.max(0, Number.isFinite(raw.top) ? raw.top / ph : 0));
		const rawW = Number.isFinite(raw.right - raw.left) ? (raw.right - raw.left) / pw : 0.02;
		const rawH = Number.isFinite(raw.bottom - raw.top) ? (raw.bottom - raw.top) / ph : 0.012;
		const bbox: PdfBlockBBox = {
			left,
			top,
			width: Math.min(1 - left, Math.max(0.02, rawW)),
			height: Math.min(1 - top, Math.max(0.012, rawH)),
		};
		const role = classifyRole(raw, bbox, bodySize, maxTopFont, state);
		const isHeading = role === "article-title" || role === "section-heading";
		return { sourceText: raw.text, role, isHeading, bbox };
	});
	for (const fig of figures) {
		const figItem: Omit<ParallelBlock, "id" | "index"> = {
			sourceText: "",
			role: "figure",
			isHeading: false,
			bbox: fig.bbox,
			imageDataUrl: fig.imageDataUrl,
		};
		const bottom = fig.bbox.top + fig.bbox.height;
		const capIdx = items.findIndex(
			(it) =>
				it.role === "figure-caption" &&
				it.bbox &&
				it.bbox.top >= fig.bbox.top - 0.04 &&
				it.bbox.top <= bottom + 0.16,
		);
		const posIdx = capIdx >= 0 ? capIdx : items.findIndex((it) => it.bbox && it.bbox.top > fig.bbox.top);
		if (posIdx >= 0) items.splice(posIdx, 0, figItem);
		else items.push(figItem);
	}
	return items.map((item, index) => ({ ...item, id: `p${page}-${index}`, index }));
}

/** 兼容入口：仅从 spans 生成当前页段落块。 */
export function groupPdfSpansToBlocks(spans: readonly PdfTextSpan[], page: number): ParallelBlock[] {
	if (spans.length === 0) return [];
	const maxRight = spans.reduce((m, s) => Math.max(m, s.left + s.width), 612);
	const maxBottom = spans.reduce((m, s) => Math.max(m, s.top + s.fontSize), 792);
	return buildPdfParallelBlocks(spans, [], { width: maxRight, height: maxBottom }, page);
}
