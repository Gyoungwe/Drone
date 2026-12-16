import type { LiteratureRefinedBlock } from "../types";
import {
	buildOverlaySpans,
	buildVisualLines,
	collectRuns,
	multiplyTransform,
	type PdfTextContentLike,
	type PdfTransformFn,
	type PdfViewportLike,
	partitionReadingStreams,
	type VisualLine,
} from "./literature-pdf-columns";

export type { PdfTextContentLike, PdfTransformFn, PdfViewportLike };

export interface ExtractedPageLayout {
	spans: string[];
	text: string;
	blocks: LiteratureRefinedBlock[];
	hasFigureCaption: boolean;
}

const SAFE_FIGURE_IMAGE_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const CJK_END_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]$/;
const CJK_START_RE = /^[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const CAPTION_RE =
	/^(?:Fig(?:ure|\.)?|Table|Supplementary\s+(?:Fig(?:ure|\.)?|Table)|Extended\s+Data\s+(?:Fig(?:ure|\.)?|Table)|图|表)\s*\d+[A-Za-z]?(?:[\s.:：—–-]|$)/i;
const LIST_ITEM_RE = /^(?:[•●▪◦‣–—*-]\s+|\d+[.)]\s+|\([a-z0-9]+\)\s+|[a-z]\)\s+)/i;
const SECTION_HEADING_RE =
	/^(?:(?:\d+(?:\.\d+)*\.?\s+)[A-Z\u4e00-\u9fff].{1,90}|(?:Abstract|Introduction|Background|Methods?|Materials\s+and\s+Methods|Results?|Discussion|Conclusions?|References?|Acknowledgements?|Data\s+Availability|Code\s+Availability|摘要|引言|背景|方法|材料与方法|结果|讨论|结论|参考文献))$/i;
const CODE_LINE_RE =
	/^(?:\$\s+\S|>\s+\S|library\(|install\.packages\(|import\s+\S|from\s+\S+\s+import\s|def\s+\w+\(|function\s+\w+\(|const\s+\w+\s*=|let\s+\w+\s*=|for\s*\(|if\s*\(|#include\b|\/\/\s|\w+\s*<-\s*\S)/;

const IMAGE_OP_NAMES = [
	"paintImageXObject",
	"paintInlineImageXObject",
	"paintImageMaskXObject",
	"paintImageXObjectRepeat",
	"paintJpegXObject",
] as const;

function median(values: readonly number[], fallback: number): number {
	if (!values.length) return fallback;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? fallback;
}

function computePageMetrics(lines: readonly VisualLine[]) {
	const weightedSizes: number[] = [];
	for (const line of lines) {
		const weight = Math.min(8, Math.max(1, Math.ceil(line.text.length / 20)));
		for (let i = 0; i < weight; i += 1) weightedSizes.push(line.fontSize);
	}
	const medianFontSize = median(weightedSizes, 12);
	const deltas: number[] = [];
	for (let i = 1; i < lines.length; i += 1) {
		const cur = lines[i];
		const prev = lines[i - 1];
		if (!cur || !prev) continue;
		const dy = cur.y - prev.y;
		if (dy >= medianFontSize * 0.65 && dy <= medianFontSize * 2.5) deltas.push(dy);
	}
	const medianLineHeight = median(deltas, medianFontSize * 1.25);
	const bodyLefts = lines
		.filter((l) => l.fontSize <= medianFontSize * 1.15 && !l.centered)
		.map((l) => l.x)
		.sort((a, b) => a - b);
	const baseLeft = bodyLefts[Math.floor(bodyLefts.length * 0.25)] ?? lines[0]?.x ?? 0;
	return { medianFontSize, medianLineHeight, baseLeft };
}

function classifyLine(
	line: VisualLine,
	medianFontSize: number,
): { kind: Exclude<LiteratureRefinedBlock["kind"], "figure">; level?: number } {
	if (CAPTION_RE.test(line.text)) return { kind: "caption" };
	if (line.isMono || (CODE_LINE_RE.test(line.text) && line.fontSize <= medianFontSize * 1.08)) {
		return { kind: "code" };
	}
	const largeFont = line.fontSize >= medianFontSize * 1.2;
	const isSectionHeading = SECTION_HEADING_RE.test(line.text);
	const looksLikeHeading =
		line.text.length <= 160 &&
		(largeFont ||
			isSectionHeading ||
			((line.isBold || line.centered) &&
				line.text.length <= 110 &&
				!/[.;,。；，]$/.test(line.text) &&
				!LIST_ITEM_RE.test(line.text)));
	if (looksLikeHeading) {
		const level = line.fontSize >= medianFontSize * 1.55 ? 1 : line.fontSize >= medianFontSize * 1.2 ? 2 : 3;
		return { kind: "heading", level };
	}
	if (LIST_ITEM_RE.test(line.text)) return { kind: "list" };
	return { kind: "paragraph" };
}

function joinWrappedText(prev: string, next: string): string {
	if (/[A-Za-z][-\u00ad]$/.test(prev) && /^[a-z]/.test(next)) return `${prev.slice(0, -1)}${next}`;
	if (CJK_END_RE.test(prev) && CJK_START_RE.test(next)) return `${prev}${next}`;
	return `${prev} ${next}`;
}

function buildStructuredBlocks(
	lines: readonly VisualLine[],
	sharedFontSize?: number,
): LiteratureRefinedBlock[] {
	if (!lines.length) return [];
	const metrics = computePageMetrics(lines);
	const medianFontSize = sharedFontSize ?? metrics.medianFontSize;
	const { medianLineHeight, baseLeft } = metrics;
	const blocks: LiteratureRefinedBlock[] = [];
	let prevLine: VisualLine | undefined;
	let codeBaseX = 0;
	for (const line of lines) {
		if (!line.text) continue;
		const cls = classifyLine(line, medianFontSize);
		const prevBlock = blocks.at(-1);
		const dy = prevLine ? line.y - prevLine.y : 0;
		const bigGap = prevLine !== undefined && dy > medianLineHeight * 1.35;
		const indent =
			prevLine !== undefined &&
			line.x - baseLeft > medianFontSize * 0.85 &&
			prevLine.x - baseLeft <= medianFontSize * 0.45 &&
			/[.!?。！？:：]$/.test(prevLine.text);
		const canMerge = prevBlock && !bigGap;
		if (canMerge && prevBlock.kind === "code" && cls.kind === "code") {
			const extraSpaces =
				line.x > codeBaseX + medianFontSize * 0.5
					? Math.min(16, Math.round((line.x - codeBaseX) / Math.max(line.fontSize * 0.6, 1)))
					: 0;
			prevBlock.text = `${prevBlock.text ?? ""}\n${" ".repeat(extraSpaces)}${line.text}`;
		} else if (
			canMerge &&
			!indent &&
			((prevBlock.kind === "caption" && cls.kind === "paragraph") ||
				(prevBlock.kind === "paragraph" && cls.kind === "paragraph") ||
				(prevBlock.kind === "heading" && cls.kind === "heading" && prevBlock.level === cls.level) ||
				(prevBlock.kind === "list" && cls.kind === "paragraph" && !LIST_ITEM_RE.test(line.text)))
		) {
			prevBlock.text = joinWrappedText(prevBlock.text ?? "", line.text);
		} else {
			if (cls.kind === "code") codeBaseX = line.x;
			blocks.push({
				kind: cls.kind,
				...(cls.level !== undefined ? { level: cls.level } : {}),
				text: line.text,
			});
		}
		prevLine = line;
	}
	return blocks;
}

export function extractStructuredPageLayout(
	content: PdfTextContentLike,
	viewport: PdfViewportLike,
	transformFn: PdfTransformFn = multiplyTransform,
): ExtractedPageLayout {
	const runs = collectRuns(content, viewport, transformFn);
	const streams = partitionReadingStreams(runs, viewport.width);
	const streamLines = streams
		.map((stream) => buildVisualLines(stream, viewport.width))
		.filter((s) => s.length);
	const allLines = streamLines.flat();
	const spans = buildOverlaySpans(allLines, viewport);
	const pageFontSize = allLines.length ? computePageMetrics(allLines).medianFontSize : undefined;
	const blocks = streamLines.flatMap((lines) => buildStructuredBlocks(lines, pageFontSize));
	const text = blocks
		.map((b) => b.text?.trim() ?? "")
		.filter(Boolean)
		.join("\n\n");
	const hasFigureCaption = blocks.some((b) => b.kind === "caption");
	return { spans, text, blocks, hasFigureCaption };
}

export async function detectPageHasEmbeddedImages(
	page: { getOperatorList?: () => Promise<{ fnArray?: readonly number[] }> },
	ops?: Record<string, number>,
): Promise<boolean> {
	if (typeof page.getOperatorList !== "function") return false;
	const targetOps = new Set<number>(
		ops
			? IMAGE_OP_NAMES.map((name) => ops[name]).filter((v): v is number => typeof v === "number")
			: [82, 83, 85, 86, 88],
	);
	if (!targetOps.size) return false;
	try {
		const list = await page.getOperatorList();
		return Array.isArray(list?.fnArray) && list.fnArray.some((op) => targetOps.has(op));
	} catch {
		return false;
	}
}

export function attachPageFigureBlock(
	blocks: readonly LiteratureRefinedBlock[],
	figure: { imageUrl: string; width?: number; height?: number; pageNumber: number },
): LiteratureRefinedBlock[] {
	if (!SAFE_FIGURE_IMAGE_URL_RE.test(figure.imageUrl)) return [...blocks];
	const captionIdx = blocks.findIndex((b) => b.kind === "caption");
	const captionText = captionIdx >= 0 ? blocks[captionIdx]?.text : undefined;
	const figureBlock: LiteratureRefinedBlock = {
		kind: "figure",
		text: captionText || `Page ${figure.pageNumber} Figure`,
		imageUrl: figure.imageUrl,
		...(figure.width ? { width: figure.width } : {}),
		...(figure.height ? { height: figure.height } : {}),
	};
	if (captionIdx >= 0) {
		return [...blocks.slice(0, captionIdx), figureBlock, ...blocks.slice(captionIdx)];
	}
	return [...blocks, figureBlock];
}
