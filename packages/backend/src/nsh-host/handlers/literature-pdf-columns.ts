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

export interface PositionedRun {
	str: string;
	x: number;
	y: number;
	width: number;
	fontSize: number;
	isMono: boolean;
	isBold: boolean;
	isSpaceOnly?: boolean;
}

export interface VisualLine {
	runs: PositionedRun[];
	explicitSpaces: boolean[];
	x: number;
	y: number;
	fontSize: number;
	isMono: boolean;
	isBold: boolean;
	centered: boolean;
	text: string;
}

const BUCKET_COUNT = 64;
const MIN_COLUMN_LINES = 3;
const MONO_FONT_RE = /(?:courier|mono|consolas|menlo|monaco|inconsolata|fira\s*code|cmtt|txtt|tt\d)/i;
const BOLD_FONT_RE = /(?:bold|black|heavy|demi|semibold|medi|cmbx|bx\d)/i;
const TIGHT_ATTACH_PREV_RE = /[/([{\-‐–]$/;
const TIGHT_ATTACH_NEXT_RE = /^[/.,;:)\]}\-‐]/;

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function multiplyTransform(m1: number[], m2: number[]): number[] {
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

export function collectRuns(
	content: PdfTextContentLike,
	viewport: PdfViewportLike,
	transformFn: PdfTransformFn,
): PositionedRun[] {
	const styles = content.styles ?? {};
	const viewportScale = Math.hypot(viewport.transform[0] ?? 1, viewport.transform[1] ?? 0) || 1;
	const runs: PositionedRun[] = [];
	for (const raw of content.items) {
		const item = raw as { str?: unknown; transform?: unknown; width?: unknown; fontName?: unknown };
		if (
			typeof item.str !== "string" ||
			item.str.length === 0 ||
			!Array.isArray(item.transform) ||
			item.transform.length < 6
		)
			continue;
		const isSpaceOnly = !item.str.trim();
		const m = transformFn(viewport.transform, item.transform as number[]);
		const fontSize = Math.hypot(m[2] ?? 0, m[3] ?? 0) || Math.hypot(m[0] ?? 0, m[1] ?? 0) || 12;
		const rawWidth =
			typeof item.width === "number" && Number.isFinite(item.width) && item.width > 0
				? item.width * viewportScale
				: fontSize * item.str.length * 0.45;
		const fontName = typeof item.fontName === "string" ? item.fontName : "";
		const fontFamily = fontName && styles[fontName]?.fontFamily ? String(styles[fontName].fontFamily) : "";
		runs.push({
			str: item.str,
			x: m[4] ?? 0,
			y: m[5] ?? 0,
			width: rawWidth,
			fontSize,
			isMono: MONO_FONT_RE.test(fontName) || MONO_FONT_RE.test(fontFamily),
			isBold: BOLD_FONT_RE.test(fontName),
			...(isSpaceOnly ? { isSpaceOnly: true } : {}),
		});
	}
	return runs;
}

function needsHorizontalSpace(prev: PositionedRun, curr: PositionedRun, hadExplicitSpace = false): boolean {
	if (prev.str.endsWith(" ") || curr.str.startsWith(" ")) return false;
	if (hadExplicitSpace) return true;
	const gap = curr.x - (prev.x + prev.width);
	const refSize = Math.max(prev.fontSize, curr.fontSize, 1);
	if (gap <= 0.12 * refSize) return false;
	if (gap <= 0.32 * refSize && (TIGHT_ATTACH_PREV_RE.test(prev.str) || TIGHT_ATTACH_NEXT_RE.test(curr.str))) {
		return false;
	}
	return true;
}

export function buildVisualLines(runs: PositionedRun[], pageWidth: number): VisualLine[] {
	if (!runs.length) return [];
	const sorted = [...runs].sort((a, b) => a.y - b.y || a.x - b.x);
	const groups: PositionedRun[][] = [];
	for (const run of sorted) {
		const lastGroup = groups.at(-1);
		const anchor = lastGroup?.find((r) => !r.isSpaceOnly) ?? lastGroup?.[0];
		if (lastGroup && anchor && Math.abs(run.y - anchor.y) <= Math.max(run.fontSize, anchor.fontSize) * 0.45) {
			lastGroup.push(run);
		} else groups.push([run]);
	}
	const lines: VisualLine[] = [];
	for (const group of groups) {
		group.sort((a, b) => a.x - b.x);
		const visibleRuns: PositionedRun[] = [];
		const explicitSpaces: boolean[] = [];
		let pendingSpace = false;
		for (const item of group) {
			if (item.isSpaceOnly) {
				if (visibleRuns.length > 0) pendingSpace = true;
				continue;
			}
			explicitSpaces.push(visibleRuns.length > 0 && pendingSpace);
			visibleRuns.push(item);
			pendingSpace = false;
		}
		if (!visibleRuns.length) continue;
		let [text, monoChars, boldChars, totalChars, weightedFont] = ["", 0, 0, 0, 0];
		for (let i = 0; i < visibleRuns.length; i += 1) {
			const run = visibleRuns[i];
			if (!run) continue;
			const prev = i > 0 ? visibleRuns[i - 1] : undefined;
			if (prev && needsHorizontalSpace(prev, run, explicitSpaces[i] === true)) text += " ";
			text += run.str;
			const len = run.str.trim().length || 1;
			totalChars += len;
			weightedFont += run.fontSize * len;
			if (run.isMono) monoChars += len;
			if (run.isBold) boldChars += len;
		}
		const first = visibleRuns[0];
		const last = visibleRuns.at(-1);
		const left = first?.x ?? 0;
		const right = last ? last.x + last.width : left;
		const leftMargin = left;
		const rightMargin = Math.max(0, pageWidth - right);
		const isMono = monoChars / Math.max(totalChars, 1) >= 0.6;
		const centered =
			pageWidth > 0 &&
			Math.max(0, right - left) < pageWidth * 0.72 &&
			leftMargin > pageWidth * 0.08 &&
			Math.abs(leftMargin - rightMargin) <= pageWidth * 0.08;
		lines.push({
			runs: visibleRuns,
			explicitSpaces,
			x: left,
			y: visibleRuns.reduce((s, r) => s + r.y, 0) / visibleRuns.length,
			fontSize: weightedFont / Math.max(totalChars, 1),
			isMono,
			isBold: boldChars / Math.max(totalChars, 1) >= 0.6,
			centered,
			text: isMono ? text.trim() : text.replaceAll(/[ \t]{2,}/g, " ").trim(),
		});
	}
	return lines;
}

export function buildOverlaySpans(lines: readonly VisualLine[], viewport: PdfViewportLike): string[] {
	const spans: string[] = [];
	const safeW = viewport.width || 1;
	const safeH = viewport.height || 1;
	for (const line of lines) {
		for (let i = 0; i < line.runs.length; i += 1) {
			const run = line.runs[i];
			if (!run) continue;
			const next = line.runs[i + 1];
			const trail = next && needsHorizontalSpace(run, next, line.explicitSpaces[i + 1] === true) ? " " : "";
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

function countDistinctBaselines(runs: readonly PositionedRun[]): number {
	let [count, lastY, lastTol] = [0, Number.NEGATIVE_INFINITY, 4];
	for (const run of runs) {
		if (run.isSpaceOnly) continue;
		if (count === 0 || Math.abs(run.y - lastY) > Math.max(run.fontSize, lastTol) * 0.45) {
			[count, lastY, lastTol] = [count + 1, run.y, run.fontSize];
		}
	}
	return count;
}

function findColumnGutterX(runs: readonly PositionedRun[], pageWidth: number): number | null {
	const bins = new Int32Array(BUCKET_COUNT);
	const [midMin, midMax] = [pageWidth * 0.44, pageWidth * 0.56];
	let nonSpanning = 0;
	for (const run of runs) {
		if (run.isSpaceOnly) continue;
		const right = run.x + run.width;
		if (run.x < midMin && right > midMax) continue;
		nonSpanning += 1;
		const startBin = Math.max(0, Math.min(BUCKET_COUNT - 1, Math.floor((run.x / pageWidth) * BUCKET_COUNT)));
		const endBin = Math.max(
			startBin,
			Math.min(BUCKET_COUNT - 1, Math.floor((right / pageWidth) * BUCKET_COUNT)),
		);
		for (let b = startBin; b <= endBin; b += 1) bins[b] = (bins[b] ?? 0) + 1;
	}
	if (nonSpanning < MIN_COLUMN_LINES * 2) return null;
	let [bestStart, bestLen, curStart] = [-1, 0, -1];
	for (let b = Math.floor(BUCKET_COUNT * 0.375); b <= Math.ceil(BUCKET_COUNT * 0.625); b += 1) {
		if ((bins[b] ?? 0) === 0) {
			if (curStart < 0) curStart = b;
			if (b - curStart + 1 > bestLen) [bestStart, bestLen] = [curStart, b - curStart + 1];
		} else curStart = -1;
	}
	if (bestStart < 0 || (bestLen / BUCKET_COUNT) * pageWidth < Math.max(10, pageWidth * 0.02)) return null;
	return ((bestStart + bestLen / 2) / BUCKET_COUNT) * pageWidth;
}

function splitBandColumns(band: readonly PositionedRun[], splitX: number): PositionedRun[][] {
	const [left, right]: [PositionedRun[], PositionedRun[]] = [[], []];
	let [lMin, lMax, rMin, rMax] = [Infinity, -Infinity, Infinity, -Infinity];
	for (const run of band) {
		if (run.x + run.width / 2 < splitX) {
			left.push(run);
			if (!run.isSpaceOnly) [lMin, lMax] = [Math.min(lMin, run.y), Math.max(lMax, run.y)];
		} else {
			right.push(run);
			if (!run.isSpaceOnly) [rMin, rMax] = [Math.min(rMin, run.y), Math.max(rMax, run.y)];
		}
	}
	if (
		countDistinctBaselines(left) >= MIN_COLUMN_LINES &&
		countDistinctBaselines(right) >= MIN_COLUMN_LINES &&
		Math.min(lMax, rMax) - Math.max(lMin, rMin) > 0
	) {
		return [left, right];
	}
	return [[...band]];
}

export function partitionReadingStreams(
	runs: readonly PositionedRun[],
	pageWidth: number,
): PositionedRun[][] {
	if (!runs.length) return [];
	if (pageWidth <= 0 || runs.length < MIN_COLUMN_LINES * 2) return [[...runs]];
	const splitX = findColumnGutterX(runs, pageWidth);
	if (splitX === null) return [[...runs]];

	const sorted = [...runs].sort((a, b) => a.y - b.y || a.x - b.x);
	const streams: PositionedRun[][] = [];
	let [pendingBand, pendingSpan]: [PositionedRun[], PositionedRun[]] = [[], []];
	const flushBand = () => {
		if (pendingBand.length) streams.push(...splitBandColumns(pendingBand, splitX));
		pendingBand = [];
	};
	const flushSpan = () => {
		if (pendingSpan.length) streams.push(pendingSpan);
		pendingSpan = [];
	};
	for (const run of sorted) {
		if (!run.isSpaceOnly && run.x < splitX - 4 && run.x + run.width > splitX + 4) {
			flushBand();
			pendingSpan.push(run);
		} else {
			flushSpan();
			pendingBand.push(run);
		}
	}
	flushSpan();
	flushBand();
	return streams;
}
