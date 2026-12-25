import { type ArtifactCommentAnchor, type ArtifactCommentAnchorKind, NshHostError } from "../types";

export const MAX_IMAGE_DIMENSION = 65_536;
export const MAX_SELECTOR_LENGTH = 512;
export const MAX_TAG_NAME_LENGTH = 64;
export const MAX_ELEMENT_TEXT_LENGTH = 500;
const REGION_SUM_TOLERANCE = 1.001;
const TAG_NAME_RE = /^[a-zA-Z][a-zA-Z0-9:_-]*$/;
const FORBIDDEN_KEYS = ["__proto__", "constructor", "prototype"] as const;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/C1, line/paragraph separators, and BiDi/invisible format chars
const STRIP_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Cf}]/gu;

type MutableAnchor = { -readonly [K in keyof ArtifactCommentAnchor]: ArtifactCommentAnchor[K] };

export function assertNoForbiddenKeys(obj: Record<string, unknown>, label: string): void {
	for (const key of FORBIDDEN_KEYS) {
		if (Object.hasOwn(obj, key)) {
			throw new NshHostError("INVALID_ARGS", `Forbidden ${label} key: ${key}`);
		}
	}
}

function own(obj: Record<string, unknown>, key: string): unknown {
	return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function parseUnitCoord(raw: unknown, field: string, requirePositive = false): number {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
		throw new NshHostError("INVALID_ARGS", `Invalid anchor ${field}`);
	}
	if (requirePositive && raw <= 0) {
		throw new NshHostError("INVALID_ARGS", `Invalid anchor ${field}`);
	}
	return raw === 0 ? 0 : raw;
}

function parseOptionalImageDim(raw: unknown, field: string): number | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_IMAGE_DIMENSION) {
		throw new NshHostError("INVALID_ARGS", `Invalid anchor ${field}`);
	}
	return raw;
}

function parseZeroOrUndefined(raw: unknown, field: string): void {
	if (raw === undefined) return;
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw !== 0) {
		throw new NshHostError("INVALID_ARGS", `Invalid anchor ${field} for image_pin`);
	}
}

function parseSanitizedText(
	raw: unknown,
	field: string,
	maxLen: number,
	allowEmpty: boolean,
): string | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || raw.includes("\0") || raw.length > maxLen) {
		throw new NshHostError("INVALID_ARGS", `Invalid anchor ${field}`);
	}
	const cleaned = raw
		.replaceAll("\r\n", " ")
		.replaceAll("\r", " ")
		.replaceAll("\n", " ")
		.replaceAll("\t", " ")
		.replaceAll(STRIP_CONTROL_RE, "")
		.trim();
	if (!cleaned) {
		if (allowEmpty) return undefined;
		throw new NshHostError("INVALID_ARGS", `Invalid anchor ${field}`);
	}
	return cleaned;
}

function applyImageDims(a: Record<string, unknown>, out: MutableAnchor): void {
	const imageWidth = parseOptionalImageDim(own(a, "imageWidth"), "imageWidth");
	const imageHeight = parseOptionalImageDim(own(a, "imageHeight"), "imageHeight");
	if (imageWidth !== undefined) out.imageWidth = imageWidth;
	if (imageHeight !== undefined) out.imageHeight = imageHeight;
}

function applyImagePin(a: Record<string, unknown>, out: MutableAnchor): void {
	out.x = parseUnitCoord(own(a, "x"), "x");
	out.y = parseUnitCoord(own(a, "y"), "y");
	parseZeroOrUndefined(own(a, "width"), "width");
	parseZeroOrUndefined(own(a, "height"), "height");
	applyImageDims(a, out);
}

function applyImageRegion(a: Record<string, unknown>, out: MutableAnchor): void {
	const x = parseUnitCoord(own(a, "x"), "x");
	const y = parseUnitCoord(own(a, "y"), "y");
	const rawWidth = parseUnitCoord(own(a, "width"), "width", true);
	const rawHeight = parseUnitCoord(own(a, "height"), "height", true);
	if (x + rawWidth > REGION_SUM_TOLERANCE || y + rawHeight > REGION_SUM_TOLERANCE) {
		throw new NshHostError("INVALID_ARGS", "Invalid image_region bounds");
	}
	const width = Math.min(rawWidth, 1 - x);
	const height = Math.min(rawHeight, 1 - y);
	if (width <= 0 || height <= 0) {
		throw new NshHostError("INVALID_ARGS", "Invalid image_region bounds");
	}
	out.x = x;
	out.y = y;
	out.width = width;
	out.height = height;
	applyImageDims(a, out);
}

function applyWebElement(a: Record<string, unknown>, out: MutableAnchor): void {
	const selector = parseSanitizedText(own(a, "selector"), "selector", MAX_SELECTOR_LENGTH, false);
	const rawTag = own(a, "tagName");
	let tagName: string | undefined;
	if (rawTag !== undefined) {
		if (typeof rawTag !== "string" || rawTag.length > MAX_TAG_NAME_LENGTH || !TAG_NAME_RE.test(rawTag)) {
			throw new NshHostError("INVALID_ARGS", "Invalid anchor tagName");
		}
		tagName = rawTag;
	}
	if (!selector && !tagName) {
		throw new NshHostError("INVALID_ARGS", "web_element anchor requires selector or tagName");
	}
	if (selector !== undefined) out.selector = selector;
	if (tagName !== undefined) out.tagName = tagName;
	const elementText = parseSanitizedText(own(a, "elementText"), "elementText", MAX_ELEMENT_TEXT_LENGTH, true);
	if (elementText !== undefined) out.elementText = elementText;
	const rawX = own(a, "x");
	const rawY = own(a, "y");
	const rawW = own(a, "width");
	const rawH = own(a, "height");
	const x = rawX !== undefined ? parseUnitCoord(rawX, "x") : undefined;
	const y = rawY !== undefined ? parseUnitCoord(rawY, "y") : undefined;
	let width = rawW !== undefined ? parseUnitCoord(rawW, "width") : undefined;
	let height = rawH !== undefined ? parseUnitCoord(rawH, "height") : undefined;
	if (x !== undefined && width !== undefined) {
		if (x + width > REGION_SUM_TOLERANCE) {
			throw new NshHostError("INVALID_ARGS", "Invalid web_element horizontal bounds");
		}
		width = Math.min(width, 1 - x);
	}
	if (y !== undefined && height !== undefined) {
		if (y + height > REGION_SUM_TOLERANCE) {
			throw new NshHostError("INVALID_ARGS", "Invalid web_element vertical bounds");
		}
		height = Math.min(height, 1 - y);
	}
	if (x !== undefined) out.x = x;
	if (y !== undefined) out.y = y;
	if (width !== undefined) out.width = width;
	if (height !== undefined) out.height = height;
	applyImageDims(a, out);
}

export function applyExtendedAnchorFields(
	kind: ArtifactCommentAnchorKind,
	a: Record<string, unknown>,
	out: MutableAnchor,
): void {
	if (kind === "image_pin") {
		applyImagePin(a, out);
	} else if (kind === "image_region") {
		applyImageRegion(a, out);
	} else if (kind === "web_element") {
		applyWebElement(a, out);
	}
}

export function formatImageSpatialNote(
	anchor: ArtifactCommentAnchor,
	idx: number,
	visual?: {
		readonly hasCrop: boolean;
		readonly hasOverview: boolean;
		readonly imageWidth?: number;
		readonly imageHeight?: number;
	},
): string | undefined {
	if (anchor.x === undefined || anchor.y === undefined) return undefined;
	const imgW = visual?.imageWidth ?? anchor.imageWidth;
	const imgH = visual?.imageHeight ?? anchor.imageHeight;
	const attachPart =
		visual?.hasCrop && visual?.hasOverview
			? "，已附局部高清放大图与全局定位图"
			: visual?.hasCrop
				? "，已附局部高清放大图"
				: visual?.hasOverview
					? "，已附全局定位图"
					: "";
	if (anchor.kind === "image_region" && anchor.width !== undefined && anchor.height !== undefined) {
		const x0 = Math.round(anchor.x * 100);
		const x1 = Math.round((anchor.x + anchor.width) * 100);
		const y0 = Math.round(anchor.y * 100);
		const y1 = Math.round((anchor.y + anchor.height) * 100);
		const pxPart =
			imgW && imgH
				? `（原图 ${Math.round(anchor.x * imgW)}..${Math.round((anchor.x + anchor.width) * imgW)} × ${Math.round(anchor.y * imgH)}..${Math.round((anchor.y + anchor.height) * imgH)} px）`
				: "";
		return `[图片批注 #${idx} · 局部区域 x=${x0}%..${x1}%, y=${y0}%..${y1}%${pxPart}${attachPart}]`;
	}
	if (anchor.kind === "image_pin") {
		const xPct = Math.round(anchor.x * 100);
		const yPct = Math.round(anchor.y * 100);
		const pxPart =
			imgW && imgH ? `（原图 ${Math.round(anchor.x * imgW)}, ${Math.round(anchor.y * imgH)} px）` : "";
		return `[图片批注 #${idx} · 定点坐标 x=${xPct}%, y=${yPct}%${pxPart}${attachPart}]`;
	}
	return undefined;
}

export function formatWebElementLine(
	anchor: ArtifactCommentAnchor,
	escapeAttr: (raw: string) => string,
	escapeText: (raw: string) => string,
): string | undefined {
	if (anchor.kind !== "web_element") return undefined;
	const attrs: string[] = [];
	if (anchor.tagName) attrs.push(`tag="${escapeAttr(anchor.tagName)}"`);
	if (anchor.selector) attrs.push(`selector="${escapeAttr(anchor.selector)}"`);
	if (anchor.x !== undefined && anchor.y !== undefined) {
		const box =
			anchor.width !== undefined && anchor.height !== undefined
				? `x=${Math.round(anchor.x * 100)}%, y=${Math.round(anchor.y * 100)}%, w=${Math.round(anchor.width * 100)}%, h=${Math.round(anchor.height * 100)}%`
				: `x=${Math.round(anchor.x * 100)}%, y=${Math.round(anchor.y * 100)}%`;
		attrs.push(`box="${escapeAttr(box)}"`);
	}
	const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
	if (anchor.elementText) {
		const singleLine = anchor.elementText
			.replaceAll("\r\n", " ")
			.replaceAll("\r", " ")
			.replaceAll("\n", " ")
			.replaceAll(STRIP_CONTROL_RE, "")
			.trim();
		if (singleLine) return `      <element${attrStr}>${escapeText(singleLine)}</element>`;
	}
	return `      <element${attrStr} />`;
}
