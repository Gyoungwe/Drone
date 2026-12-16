import type { LiteratureRefinedBlock } from "../types";

export interface PdfViewportLike {
	width: number;
	height: number;
	transform: number[];
}
export interface PdfTextContentLike {
	items: readonly unknown[];
	styles?: Record<string, { fontFamily?: string }>;
}
export type PdfTransformFn = (m1: number[], m2: number[]) => number[];
export interface ExtractedPageLayout {
	spans: string[];
	text: string;
	blocks: LiteratureRefinedBlock[];
	hasFigureCaption: boolean;
}
interface PositionedRun {
	str: string;
	x: number;
	y: number;
	width: number;
	fontSize: number;
	isMono: boolean;
	isBold: boolean;
}
interface VisualLine {
	runs: PositionedRun[];
	x: number;
	y: number;
	fontSize: number;
	isMono: boolean;
	isBold: boolean;
	centered: boolean;
	text: string;
}

const MONO_FONT_RE = /(?:courier|mono|consolas|menlo|monaco|inconsolata|fira\s*code|cmtt|txtt|tt\d)/i;
const BOLD_FONT_RE = /(?:bold|black|heavy|demi|semibold|medi|cmbx|bx\d)/i;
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

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function multiplyTransform(m1: number[], m2: number[]): number[] {
	const [a1 = 1, b1 = 0, c1 = 0, d1 = 1, e1 = 0, f1 = 0] = m1;
	const [a2 = 1, b2 = 0, c2 = 0, d2 = 1, e2 = 0, f2 = 0] = m2;
	return [
		a1 * a2 + c1 * b2,
		b1 * a2 + d1 * b2,
		a1 * c2 + c1 * d2,
		b1 * c2 + d1 * d2,
		a1 * e2 + c1 * f2 + e1,
		b1 * e2 + d1 * f2 + f1,
	];
}

function collectRuns(
	content: PdfTextContentLike,
	viewport: PdfViewportLike,
	transformFn: PdfTransformFn,
): PositionedRun[] {
	const styles = content.styles ?? {};
	const runs: PositionedRun[] = [];
	for (const raw of content.items) {
		const item = raw as { str?: unknown; transform?: unknown; width?: unknown; fontName?: unknown };
		if (
			typeof item.str !== "string" ||
			!item.str.trim() ||
			!Array.isArray(item.transform) ||
			item.transform.length < 6
		)
			continue;
		const m = transformFn(viewport.transform, item.transform as number[]);
		const fontSize = Math.hypot(m[2] ?? 0, m[3] ?? 0) || Math.hypot(m[0] ?? 0, m[1] ?? 0) || 12;
		const width =
			typeof item.width === "number" && Number.isFinite(item.width) && item.width > 0
				? item.width
				: fontSize * item.str.length * 0.45;
		const fontName = typeof item.fontName === "string" ? item.fontName : "";
		const fontFamily = fontName && styles[fontName]?.fontFamily ? String(styles[fontName].fontFamily) : "";
		runs.push({
			str: item.str,
			x: m[4] ?? 0,
			y: m[5] ?? 0,
			width,
			fontSize,
			isMono: MONO_FONT_RE.test(fontName) || MONO_FONT_RE.test(fontFamily),
			isBold: BOLD_FONT_RE.test(fontName),
		});
	}
	return runs;
}

function needsHorizontalSpace(prev: PositionedRun, curr: PositionedRun): boolean {
	if (prev.str.endsWith(" ") || curr.str.startsWith(" ")) return false;
	const gap = curr.x - (prev.x + prev.width);
	const refSize = Math.max(prev.fontSize, curr.fontSize, 1);
	return gap > 0.12 * refSize;
}

function buildVisualLines(runs: PositionedRun[], pageWidth: number): VisualLine[] {
	if (!runs.length) return [];
	const sorted = [...runs].sort((a, b) => a.y - b.y || a.x - b.x);
	const groups: PositionedRun[][] = [];
	for (const run of sorted) {
		const lastGroup = groups.at(-1);
		const anchor = lastGroup?.[0];
		if (lastGroup && anchor && Math.abs(run.y - anchor.y) <= Math.max(run.fontSize, anchor.fontSize) * 0.45) {
			lastGroup.push(run);
		} else groups.push([run]);
	}
	return groups.map((group) => {
		group.sort((a, b) => a.x - b.x);
		let [text, monoChars, boldChars, totalChars, weightedFont] = ["", 0, 0, 0, 0];
		for (let i = 0; i < group.length; i += 1) {
			const run = group[i];
			if (!run) continue;
			const prev = i > 0 ? group[i - 1] : undefined;
			if (prev && needsHorizontalSpace(prev, run)) text += " ";
			text += run.str;
			const len = run.str.trim().length || 1;
			totalChars += len;
			weightedFont += run.fontSize * len;
			if (run.isMono) monoChars += len;
			if (run.isBold) boldChars += len;
		}
		const first = group[0];
		const last = group.at(-1);
		const left = first?.x ?? 0;
		const right = last ? last.x + last.width : left;
		const leftMargin = left;
		const rightMargin = Math.max(0, pageWidth - right);
		const centered =
			pageWidth > 0 &&
			Math.max(0, right - left) < pageWidth * 0.72 &&
			leftMargin > pageWidth * 0.08 &&
			Math.abs(leftMargin - rightMargin) <= pageWidth * 0.08;
		return {
			runs: group,
			x: left,
			y: group.reduce((s, r) => s + r.y, 0) / group.length,
			fontSize: weightedFont / Math.max(totalChars, 1),
			isMono: monoChars / Math.max(totalChars, 1) >= 0.6,
			isBold: boldChars / Math.max(totalChars, 1) >= 0.6,
			centered,
			text: text.replaceAll(/[ \t]{2,}/g, " ").trim(),
		};
	});
}

function buildOverlaySpans(lines: readonly VisualLine[], viewport: PdfViewportLike): string[] {
	const spans: string[] = [];
	const safeW = viewport.width || 1;
	const safeH = viewport.height || 1;
	for (const line of lines) {
		for (let i = 0; i < line.runs.length; i += 1) {
			const run = line.runs[i];
			if (!run) continue;
			const next = line.runs[i + 1];
			const trail = next && needsHorizontalSpace(run, next) ? " " : "";
			const left = (100 * run.x) / safeW;
			const top = (100 * (run.y - run.fontSize * 0.85)) / safeH;
			const widthRatio = run.width / safeW;
			const fontSizeVw = (100 * run.fontSize) / safeW;
			spans.push(
				`<span data-width="${widthRatio}" style="left:${left}%;top:${top}%;font-size:${fontSizeVw}vw">${escapeHtml(run.str + trail)}</span>`,
			);
		}
	}
	return spans;
}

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
	if (/[A-Za-z]-$/.test(prev) && /^[a-z]/.test(next)) return `${prev.slice(0, -1)}${next}`;
	return `${prev} ${next}`;
}

function buildStructuredBlocks(lines: readonly VisualLine[]): LiteratureRefinedBlock[] {
	if (!lines.length) return [];
	const { medianFontSize, medianLineHeight, baseLeft } = computePageMetrics(lines);
	const blocks: LiteratureRefinedBlock[] = [];
	let prevLine: VisualLine | undefined;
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
			prevBlock.text = `${prevBlock.text ?? ""}\n${line.text}`;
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
	const lines = buildVisualLines(runs, viewport.width);
	const spans = buildOverlaySpans(lines, viewport);
	const blocks = buildStructuredBlocks(lines);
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
