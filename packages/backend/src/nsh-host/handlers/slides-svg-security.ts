import { NshHostError } from "../types";

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/iu;
const UNSAFE_CSS_COMPACT_RE =
	/@(?:import|charset|namespace)|(?:javascript|vbscript):|data:text\/html|expression\(|(?:-[a-z]+-)?image-set\(|(?:behavior|-moz-binding):/iu;
const URL_CALL_RE = /url\s*\(/giu;
const XML_PI_TARGET_RE = /^<\?\s*([A-Za-z_][\w.:-]*)/u;
const FORBIDDEN_DTD_DECL_RE = /<!entity\b|<!attlist\b|\[/iu;

export const FUNCIRI_ATTR_LOCAL_NAMES = new Set(
	"fill,stroke,clip-path,mask,filter,marker-start,marker-mid,marker-end".split(","),
);

export function hasForbiddenDtdDecl(decl: string): boolean {
	return FORBIDDEN_DTD_DECL_RE.test(decl);
}

export function decodeXmlEntities(raw: string): string {
	return raw.replaceAll(/&#x([0-9a-f]+);|&#(\d+);|&(amp|lt|gt|quot|apos|colon);/giu, (m, hex, dec, named) => {
		if (hex) return String.fromCodePoint(Number.parseInt(hex, 16) & 0x10ffff);
		if (dec) return String.fromCodePoint(Number.parseInt(dec, 10) & 0x10ffff);
		const map: Record<string, string> = {
			amp: "&",
			lt: "<",
			gt: ">",
			quot: '"',
			apos: "'",
			colon: ":",
		};
		return map[String(named ?? "").toLowerCase()] ?? m;
	});
}

export function normalizeCssText(raw: string): string {
	return decodeXmlEntities(raw)
		.replaceAll(/\/\*[\s\S]*?(?:\*\/|$)/gu, "")
		.replaceAll(/\\(?:\r\n|[\n\r\f])/gu, "")
		.replaceAll(/\\([0-9a-fA-F]{1,6})(?:\r\n|[\t\r\n\f ])?/gu, (_, hex: string) => {
			const cp = Number.parseInt(hex, 16);
			return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
		})
		.replaceAll(/\\([^\n\r\f0-9a-fA-F])/gu, "$1")
		.replaceAll(/[\p{Cc}]+/gu, "");
}

export function findUnsafeStyleReason(styleText: string): string | null {
	const cleaned = normalizeCssText(styleText);
	const compact = cleaned.replaceAll(/\s+/gu, "").toLowerCase();
	if (UNSAFE_CSS_COMPACT_RE.test(compact)) {
		return "Blocked unsafe CSS directive or function in SVG style";
	}
	URL_CALL_RE.lastIndex = 0;
	for (let m = URL_CALL_RE.exec(cleaned); m !== null; m = URL_CALL_RE.exec(cleaned)) {
		const openEnd = m.index + m[0].length;
		const close = cleaned.indexOf(")", openEnd);
		const inner = (close < 0 ? cleaned.slice(openEnd) : cleaned.slice(openEnd, close))
			.trim()
			.replaceAll(/^["']|["']$/gu, "")
			.trim();
		if (inner && !inner.startsWith("#") && !SAFE_DATA_IMAGE_RE.test(inner)) {
			return `Blocked external url() in SVG style: ${inner.slice(0, 64)}`;
		}
		URL_CALL_RE.lastIndex = close < 0 ? cleaned.length : close + 1;
	}
	return null;
}

export function isSafeXmlDeclaration(pi: string): boolean {
	const match = XML_PI_TARGET_RE.exec(pi);
	return match?.[1]?.toLowerCase() === "xml";
}

export interface ExtractedStyleElement {
	readonly cssText: string;
	readonly closeStart: number;
	readonly closeEnd: number;
}

export function extractStyleElement(
	src: string,
	start: number,
	rawTagName: string,
): ExtractedStyleElement | null {
	const closePrefix = `</${rawTagName.toLowerCase()}`;
	const lower = src.toLowerCase();
	let cssText = "";
	let pos = start;
	while (pos < src.length) {
		const lt = src.indexOf("<", pos);
		if (lt < 0) return null;
		cssText += src.slice(pos, lt);
		if (src.startsWith("<![CDATA[", lt)) {
			const end = src.indexOf("]]>", lt + 9);
			if (end < 0) return null;
			cssText += src.slice(lt + 9, end);
			pos = end + 3;
			continue;
		}
		if (src.startsWith("<!--", lt)) {
			const end = src.indexOf("-->", lt + 4);
			if (end < 0) return null;
			pos = end + 3;
			continue;
		}
		if (src.startsWith("<?", lt)) {
			const end = src.indexOf("?>", lt + 2);
			if (end < 0) return null;
			pos = end + 2;
			continue;
		}
		if (lower.startsWith(closePrefix, lt)) {
			let i = lt + closePrefix.length;
			while (i < src.length && /\s/u.test(src[i] ?? "")) i++;
			if (src[i] === ">") {
				return { cssText, closeStart: lt, closeEnd: i + 1 };
			}
		}
		cssText += "<";
		pos = lt + 1;
	}
	return null;
}

export function findDeclEndLinear(src: string, lt: number, maxTagLen: number): number {
	const limit = Math.min(src.length, lt + maxTagLen + 1);
	let quote = "";
	let bracketDepth = 0;
	for (let i = lt + 2; i < limit; i++) {
		const ch = src[i];
		if (quote) {
			if (ch === quote) quote = "";
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === "[") bracketDepth++;
		else if (ch === "]" && bracketDepth > 0) bracketDepth--;
		else if (ch === ">" && bracketDepth === 0) return i;
	}
	return -1;
}

export function consumeInlineSvgSpecial(
	svgContent: string,
	lt: number,
	maxTagLen: number,
): { readonly chunk: string; readonly next: number } | null {
	if (svgContent.startsWith("<!--", lt)) {
		const end = svgContent.indexOf("-->", lt + 4);
		const next = end < 0 ? svgContent.length : end + 3;
		return { chunk: svgContent.slice(lt, next), next };
	}
	if (svgContent.startsWith("<![CDATA[", lt)) {
		const end = svgContent.indexOf("]]>", lt + 9);
		if (end < 0) throw new NshHostError("INVALID_PATH", "Unclosed CDATA section in SVG");
		return { chunk: svgContent.slice(lt, end + 3), next: end + 3 };
	}
	if (svgContent.startsWith("<?", lt)) {
		const end = svgContent.indexOf("?>", lt + 2);
		if (end < 0) throw new NshHostError("INVALID_PATH", "Unclosed XML processing instruction in SVG");
		const pi = svgContent.slice(lt, end + 2);
		if (!isSafeXmlDeclaration(pi)) {
			throw new NshHostError("INVALID_PATH", "Blocked unsafe XML processing instruction in SVG");
		}
		return { chunk: pi, next: end + 2 };
	}
	if (svgContent.startsWith("<!", lt)) {
		const declEnd = findDeclEndLinear(svgContent, lt, maxTagLen);
		if (declEnd < 0) throw new NshHostError("INVALID_PATH", "Unclosed or oversized SVG declaration");
		const decl = svgContent.slice(lt, declEnd + 1);
		if (hasForbiddenDtdDecl(decl)) {
			throw new NshHostError("INVALID_PATH", "Blocked SVG DTD entity or internal subset");
		}
		return { chunk: decl, next: declEnd + 1 };
	}
	return null;
}
