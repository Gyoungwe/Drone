import { NshHostError } from "../types";

const LOCAL_FRAGMENT_RE = /^#[-A-Za-z0-9_:.]+$/;
const TAG_NAME_CHAR_RE = /[A-Za-z0-9_.:-]/;
const ALLOWED_TAGS = new Set(
	"svg g a defs title desc symbol use style path rect circle ellipse line polyline polygon text tspan textpath lineargradient radialgradient stop clippath mask pattern marker filter fegaussianblur feoffset feblend fecolormatrix fecomponenttransfer fefuncr fefuncg fefuncb fefunca fecomposite femerge femergenode feflood fedropshadow femorphology feturbulence fedisplacementmap".split(
		" ",
	),
);
const ALLOWED_ATTRS = new Set(
	"id class viewbox width height x y x1 y1 x2 y2 cx cy r rx ry d points dx dy rotate textlength lengthadjust preserveaspectratio version baseprofile transform gradientunits gradienttransform spreadmethod patternunits patterncontentunits patterntransform maskunits maskcontentunits clippathunits filterunits primitiveunits markerwidth markerheight refx refy orient markerunits offset stop-color stop-opacity startoffset method spacing xml:space xml:lang xmlns xmlns:xlink aria-label aria-hidden role fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity color display visibility overflow font-family font-size font-weight font-style font-variant text-anchor dominant-baseline alignment-baseline letter-spacing word-spacing text-decoration writing-mode direction shape-rendering text-rendering image-rendering vector-effect paint-order mix-blend-mode isolation clip-rule clip-path mask filter marker-start marker-mid marker-end style href xlink:href in in2 result stddeviation values type mode operator k1 k2 k3 k4 flood-color flood-opacity radius basefrequency numoctaves seed scale xchannelselector ychannelselector slope intercept amplitude exponent tablevalues".split(
		" ",
	),
);
const FUNCIRI_ATTRS = new Set(
	"fill stroke clip-path mask filter marker-start marker-mid marker-end".split(" "),
);
const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	colon: ":",
};

function decodeXmlEntities(raw: string): string {
	if (!raw.includes("&")) return raw;
	return raw.replaceAll(
		/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));?/gi,
		(m, hex?: string, dec?: string, name?: string) => {
			if (hex || dec) {
				const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
				return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
			}
			return (name ? NAMED_ENTITIES[name.toLowerCase()] : undefined) ?? m;
		},
	);
}

const escapeXmlText = (text: string) =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escapeXmlAttr = (value: string) => escapeXmlText(value).replaceAll('"', "&quot;");

function stripCssComments(css: string): string {
	let out = "";
	for (let i = 0; i < css.length; ) {
		const start = css.indexOf("/*", i);
		if (start === -1) return out + css.slice(i);
		out += css.slice(i, start);
		const end = css.indexOf("*/", start + 2);
		if (end === -1) return out;
		i = end + 2;
	}
	return out;
}

function decodeCssEscapes(css: string): string {
	if (!css.includes("\\")) return css;
	return css
		.replaceAll(/\\([0-9a-f]{1,6})[\t\r\n\f ]?/gi, (_, hex: string) => {
			const cp = Number.parseInt(hex, 16);
			return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
		})
		.replaceAll(/\\([\s\S])/g, "$1")
		.replaceAll("\\", "");
}

const UNSAFE_CSS_POST_RE =
	/@(?:import|charset|namespace)\b|(?:-[a-z]+-)?image-set\s*\(|expression\s*\(|(?:behavior|-moz-binding)\s*:|\\/i;

function sanitizeSvgCss(rawCss: string): string {
	const out = decodeCssEscapes(stripCssComments(rawCss))
		.replaceAll(/@(?:import|charset|namespace)\b[^;{}]*(?:;|$)/gi, " ")
		.replaceAll(/(?:behavior|-moz-binding)\s*:[^;{}]*(?:;|$)/gi, " ")
		.replaceAll(/expression\s*\([^)]*\)/gi, "none")
		.replaceAll(/(?:-[a-z]+-)?image-set\s*\([^)]*\)/gi, "none")
		.replaceAll(/url\s*\(([^)]*)\)/gi, (_, inner: string) => {
			const ref = inner.trim().replaceAll(/^["']|["']$/g, "");
			return LOCAL_FRAGMENT_RE.test(ref) ? `url(${ref})` : "none";
		});
	return UNSAFE_CSS_POST_RE.test(out) ? "" : out;
}

function extractStyleText(raw: string): string {
	let out = "";
	for (let i = 0; i < raw.length; ) {
		const lt = raw.indexOf("<", i);
		if (lt === -1) return out + decodeXmlEntities(raw.slice(i));
		if (lt > i) out += decodeXmlEntities(raw.slice(i, lt));
		if (raw.startsWith("<!--", lt)) {
			const end = raw.indexOf("-->", lt + 4);
			if (end === -1) return out;
			i = end + 3;
		} else if (raw.startsWith("<![CDATA[", lt)) {
			const end = raw.indexOf("]]>", lt + 9);
			if (end === -1) throw new NshHostError("INVALID_FILE", "Unclosed CDATA section in SVG");
			out += raw.slice(lt + 9, end);
			i = end + 3;
		} else {
			const gt = raw.indexOf(">", lt + 1);
			if (gt === -1) return out;
			i = gt + 1;
		}
	}
	return out;
}

function sanitizeAttribute(rawName: string, rawValue: string): string | null {
	const name = rawName.toLowerCase();
	if (name.startsWith("on") || !ALLOWED_ATTRS.has(name)) return null;
	const decoded = decodeXmlEntities(rawValue);
	if (name === "xmlns")
		return decoded.trim() === "http://www.w3.org/2000/svg" ? `xmlns="${decoded.trim()}"` : null;
	if (name === "xmlns:xlink")
		return decoded.trim() === "http://www.w3.org/1999/xlink" ? `xmlns:xlink="${decoded.trim()}"` : null;
	if (name === "href" || name === "xlink:href") {
		const trimmed = decoded.trim();
		return LOCAL_FRAGMENT_RE.test(trimmed) ? `${name}="${escapeXmlAttr(trimmed)}"` : null;
	}
	if (name === "style") {
		const css = sanitizeSvgCss(decoded).trim();
		return css ? `style="${escapeXmlAttr(css)}"` : null;
	}
	if (FUNCIRI_ATTRS.has(name) && (decoded.includes("\\") || decoded.includes("("))) {
		const clean = sanitizeSvgCss(decoded).trim();
		return clean ? `${name}="${escapeXmlAttr(clean)}"` : null;
	}
	return `${name}="${escapeXmlAttr(decoded)}"`;
}

function parseAttributes(raw: string, start: number): { attrs: string[]; end: number; selfClosing: boolean } {
	const attrs: string[] = [];
	let i = start;
	const len = raw.length;
	while (i < len) {
		while (i < len && /\s/.test(raw[i] ?? "")) i += 1;
		if (i >= len || raw[i] === ">") return { attrs, end: Math.min(len, i + 1), selfClosing: false };
		if (raw[i] === "/" && raw[i + 1] === ">") return { attrs, end: i + 2, selfClosing: true };
		if (raw[i] === "/") {
			i += 1;
			continue;
		}
		const nameStart = i;
		while (i < len && TAG_NAME_CHAR_RE.test(raw[i] ?? "")) i += 1;
		if (i === nameStart) {
			i += 1;
			continue;
		}
		const attrName = raw.slice(nameStart, i);
		while (i < len && /\s/.test(raw[i] ?? "")) i += 1;
		let attrVal = "";
		if (raw[i] === "=") {
			i += 1;
			while (i < len && /\s/.test(raw[i] ?? "")) i += 1;
			const q = raw[i];
			if (q === '"' || q === "'") {
				const close = raw.indexOf(q, i + 1);
				if (close === -1) return { attrs, end: len, selfClosing: false };
				attrVal = raw.slice(i + 1, close);
				i = close + 1;
			} else {
				const valStart = i;
				while (i < len && !/[\s>]/.test(raw[i] ?? "") && !(raw[i] === "/" && raw[i + 1] === ">")) i += 1;
				attrVal = raw.slice(valStart, i);
			}
		}
		const clean = sanitizeAttribute(attrName, attrVal);
		if (clean) attrs.push(clean);
	}
	return { attrs, end: len, selfClosing: false };
}

function consumeDirective(
	raw: string,
	lower: string,
	i: number,
	skipping: boolean,
): { next: number; emit: string } {
	if (raw.startsWith("<!--", i)) {
		const end = raw.indexOf("-->", i + 4);
		return { next: end === -1 ? raw.length : end + 3, emit: "" };
	}
	if (raw.startsWith("<![CDATA[", i)) {
		const end = raw.indexOf("]]>", i + 9);
		if (end === -1) throw new NshHostError("INVALID_FILE", "Unclosed CDATA section in SVG");
		return { next: end + 3, emit: skipping ? "" : escapeXmlText(raw.slice(i + 9, end)) };
	}
	if (lower.startsWith("<!entity", i) || lower.startsWith("<!attlist", i))
		throw new NshHostError("INVALID_FILE", "SVG entity or attlist declarations are not allowed");
	if (lower.startsWith("<!doctype", i)) {
		let quote = "";
		for (let j = i + 9; j < raw.length; j += 1) {
			const ch = raw[j];
			if (quote) {
				if (ch === quote) quote = "";
			} else if (ch === '"' || ch === "'") quote = ch;
			else if (ch === "[")
				throw new NshHostError("INVALID_FILE", "SVG DOCTYPE internal subset is not allowed");
			else if (ch === ">") return { next: j + 1, emit: "" };
		}
		throw new NshHostError("INVALID_FILE", "Unclosed SVG DOCTYPE declaration");
	}
	const end = raw.indexOf(">", i + 2);
	return { next: end === -1 ? raw.length : end + 1, emit: "" };
}

function consumeTag(input: string, lower: string, i: number, skipStack: string[], parts: string[]): number {
	const len = input.length;
	const isClose = input[i + 1] === "/";
	const nameStart = i + (isClose ? 2 : 1);
	let j = nameStart;
	while (j < len && TAG_NAME_CHAR_RE.test(input[j] ?? "")) j += 1;
	const tagName = lower.slice(nameStart, j);
	const nextCh = input[j];
	if (j === nameStart || (nextCh !== undefined && nextCh !== ">" && nextCh !== "/" && !/\s/.test(nextCh))) {
		if (skipStack.length === 0) parts.push("&lt;");
		return i + 1;
	}
	if (isClose) {
		const closeEnd = input.indexOf(">", j);
		if (skipStack.length > 0) {
			const idx = skipStack.lastIndexOf(tagName);
			if (idx !== -1) skipStack.length = idx;
		} else if (ALLOWED_TAGS.has(tagName)) parts.push(`</${tagName}>`);
		return closeEnd === -1 ? len : closeEnd + 1;
	}
	const parsed = parseAttributes(input, j);
	if (skipStack.length > 0 || tagName.includes(":") || !ALLOWED_TAGS.has(tagName)) {
		if (!parsed.selfClosing) skipStack.push(tagName);
		return parsed.end;
	}
	if (tagName === "style" && !parsed.selfClosing) {
		const closeIdx = lower.indexOf("</style", parsed.end);
		if (closeIdx === -1) return len;
		const closeEnd = input.indexOf(">", closeIdx + 7);
		const cssBody = escapeXmlText(sanitizeSvgCss(extractStyleText(input.slice(parsed.end, closeIdx))));
		parts.push(`<style>${cssBody}</style>`);
		return closeEnd === -1 ? len : closeEnd + 1;
	}
	const attrStr = parsed.attrs.length > 0 ? ` ${parsed.attrs.join(" ")}` : "";
	parts.push(parsed.selfClosing ? `<${tagName}${attrStr}/>` : `<${tagName}${attrStr}>`);
	return parsed.end;
}

/** Single-pass linear O(N) strict-allowlist SVG tokenizer and reserializer. */
export function sanitizeSvg(raw: string): string {
	if (raw.includes("\0")) throw new NshHostError("INVALID_FILE", "SVG contains NUL bytes");
	const input = raw.replace(/^\uFEFF/, "");
	const lower = input.toLowerCase();
	const skipStack: string[] = [];
	const parts: string[] = [];
	for (let i = 0; i < input.length; ) {
		const lt = input.indexOf("<", i);
		if (lt === -1) {
			if (skipStack.length === 0) parts.push(escapeXmlText(input.slice(i)));
			break;
		}
		if (lt > i && skipStack.length === 0) parts.push(escapeXmlText(input.slice(i, lt)));
		if (input[lt + 1] === "!") {
			const res = consumeDirective(input, lower, lt, skipStack.length > 0);
			if (res.emit) parts.push(res.emit);
			i = res.next;
		} else if (input[lt + 1] === "?") {
			const end = input.indexOf("?>", lt + 2);
			if (end === -1) throw new NshHostError("INVALID_FILE", "Unclosed XML processing instruction");
			i = end + 2;
		} else {
			i = consumeTag(input, lower, lt, skipStack, parts);
		}
	}
	return parts.join("");
}

/** Linear O(N) check that a buffer begins with an SVG document root (no NUL bytes, no DTD subsets). */
export function looksLikeSvg(buf: Buffer): boolean {
	if (buf.includes(0)) return false;
	const head = buf
		.subarray(0, Math.min(buf.length, 4096))
		.toString("utf8")
		.replace(/^\uFEFF/, "");
	const lower = head.toLowerCase();
	for (let i = 0; i < head.length; ) {
		while (i < head.length && /\s/.test(head[i] ?? "")) i += 1;
		if (head.startsWith("<?", i)) {
			const end = head.indexOf("?>", i + 2);
			if (end === -1) return false;
			i = end + 2;
		} else if (head.startsWith("<!--", i)) {
			const end = head.indexOf("-->", i + 4);
			if (end === -1) return false;
			i = end + 3;
		} else if (lower.startsWith("<!doctype", i)) {
			i = consumeDirective(head, lower, i, true).next;
		} else {
			return /^<svg(?:\s|>|\/)/i.test(head.slice(i, i + 8));
		}
	}
	return false;
}
