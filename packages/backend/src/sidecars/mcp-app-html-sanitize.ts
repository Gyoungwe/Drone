import { NshHostError } from "../nsh-host/types";
import {
	decodeHtmlEntities,
	findHtmlTagEnd,
	isExternalOrUnsafeUrl,
	normalizeUrlForClassification,
	stripAsciiControlChars,
} from "./asset-policy";
import { rewriteAndAssertExternalSidecarHtml } from "./html-rewriter";
import { type SidecarThemeTokens, sanitizeThemeVariables } from "./preload-bridge";

const ESC_MAP: Readonly<Record<string, string>> = {
	"&": "&amp;",
	'"': "&quot;",
	"'": "&#39;",
	"<": "&lt;",
	">": "&gt;",
};
const escAttr = (v: string): string => v.replaceAll(/[&"'<>]/gu, (c) => ESC_MAP[c] ?? c);

const FORBIDDEN_VOID_TAGS = new Set(["base", "embed"]);
const FORBIDDEN_PAIRED_TAGS = new Set(["iframe", "object", "applet", "frame", "frameset"]);
const FORM_ACTION_TAGS = new Set(["form", "button", "input"]);
const URL_ATTRS = new Set(["href", "xlink:href", "src", "action", "formaction"]);
const UNSAFE_SCHEME_RE =
	/^(?:javascript|vbscript|data:\s*(?:text\/(?:html|javascript|ecmascript|xml)|application\/(?:javascript|x-javascript|ecmascript|xhtml\+xml)|image\/svg\+xml))/iu;
const CSS_ESCAPE_RE = /\\(?:([0-9a-f]{1,6})[\t\n\f\r ]?|([^\n\r\f0-9a-f])[\t\n\f\r ]?)/giu;
const CSS_COMMENT_RE = /\/\*[\s\S]*?(?:\*\/|$)/gu;
const CSS_IMPORT_NORM_RE = /@import\s*(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s)"';<>]+))\s*\)?[^;<]*;?/giu;
const CSS_URL_NORM_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)"'<>]+))\s*\)/giu;

type ParsedAttr = { readonly raw: string; readonly name: string; readonly value: string };
type CloseTagSpan = { readonly start: number; readonly end: number };

function decodeCssEscapes(raw: string): string {
	return raw.replaceAll(CSS_ESCAPE_RE, (full, hex?: string, lit?: string) => {
		if (hex) {
			const cp = Number.parseInt(hex, 16);
			return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
		}
		return lit ?? full;
	});
}

function parseTagAttrs(attrs: string): ParsedAttr[] {
	const out: ParsedAttr[] = [];
	let i = 0;
	while (i < attrs.length) {
		while (i < attrs.length && /[\s/]/u.test(attrs[i] ?? "")) i += 1;
		if (i >= attrs.length) break;
		const start = i;
		while (i < attrs.length && !/[\s=/>]/u.test(attrs[i] ?? "")) i += 1;
		const name = attrs.slice(start, i).toLowerCase();
		while (i < attrs.length && /\s/u.test(attrs[i] ?? "")) i += 1;
		if (attrs[i] !== "=") {
			if (name) out.push({ raw: attrs.slice(start, i).trim(), name, value: "" });
			continue;
		}
		i += 1;
		while (i < attrs.length && /\s/u.test(attrs[i] ?? "")) i += 1;
		const q = attrs[i];
		let value = "";
		if (q === '"' || q === "'") {
			i += 1;
			const valStart = i;
			while (i < attrs.length && attrs[i] !== q) i += 1;
			value = attrs.slice(valStart, i);
			if (attrs[i] === q) i += 1;
		} else {
			const valStart = i;
			while (i < attrs.length && !/[\s>]/u.test(attrs[i] ?? "")) i += 1;
			value = attrs.slice(valStart, i);
		}
		if (name) out.push({ raw: attrs.slice(start, i), name, value });
	}
	return out;
}

function stripCssExternalRefs(css: string): { readonly css: string; readonly stripped: number } {
	let stripped = 0;
	const normalized = decodeCssEscapes(css.replaceAll(CSS_COMMENT_RE, ""));
	const clean = normalized
		.replaceAll(CSS_IMPORT_NORM_RE, (full, q1?: string, q2?: string, q3?: string) => {
			const target = q1 ?? q2 ?? q3 ?? "";
			if (!target || isExternalOrUnsafeUrl(target, { allowSafeDataOrBlob: false })) {
				stripped += 1;
				return "";
			}
			return full;
		})
		.replaceAll(CSS_URL_NORM_RE, (full, q1?: string, q2?: string, q3?: string) => {
			if (isExternalOrUnsafeUrl(q1 ?? q2 ?? q3 ?? "", { allowSafeDataOrBlob: true })) {
				stripped += 1;
				return "none";
			}
			return full;
		});
	return { css: stripped > 0 ? clean : css, stripped };
}

function cleanElementTag(tagName: string, attrs: string, selfClosing: boolean) {
	let stripped = 0;
	const kept: string[] = [];
	for (const a of parseTagAttrs(attrs)) {
		if (
			/^on[a-z]+$/u.test(a.name) ||
			(FORM_ACTION_TAGS.has(tagName) && (a.name === "action" || a.name === "formaction")) ||
			(URL_ATTRS.has(a.name) && UNSAFE_SCHEME_RE.test(normalizeUrlForClassification(a.value)))
		) {
			stripped += 1;
			continue;
		}
		if (a.name === "style") {
			const decodedStyle = decodeHtmlEntities(a.value);
			const res = stripCssExternalRefs(decodedStyle);
			stripped += res.stripped;
			kept.push(res.stripped > 0 ? `style="${escAttr(res.css)}"` : a.raw);
			continue;
		}
		kept.push(a.raw);
	}
	const attrStr = kept.length > 0 ? ` ${kept.join(" ")}` : "";
	return { tag: `<${tagName}${attrStr}${selfClosing ? " /" : ""}>`, stripped };
}

function findCloseTagSpan(html: string, tagName: string, from: number): CloseTagSpan | null {
	const closeRe = new RegExp(`<\\/${tagName}(?=[\\s/>])`, "giu");
	closeRe.lastIndex = from;
	const m = closeRe.exec(html);
	if (!m) return null;
	const end = findHtmlTagEnd(html, closeRe.lastIndex);
	if (end === -1) {
		throw new NshHostError("SECURITY_ERROR", `Unterminated </${tagName}> tag in MCP App document`);
	}
	return { start: m.index, end: end + 1 };
}

function requireCloseTagSpan(html: string, tagName: string, from: number): CloseTagSpan {
	const span = findCloseTagSpan(html, tagName, from);
	if (!span) {
		throw new NshHostError(
			"SECURITY_ERROR",
			tagName === "script"
				? "SECURITY_ERROR: Unterminated <script> tag (Un-nonced script)"
				: `SECURITY_ERROR: Unterminated <${tagName}> tag in MCP App document`,
		);
	}
	return span;
}

function handleSpecialOpenTag(
	rawHtml: string,
	tagName: string,
	attrs: string,
	openStart: number,
	tagEnd: number,
	selfClosing: boolean,
	svgDepth: number,
): { readonly piece: string; readonly nextPos: number; readonly stripped: number } | null {
	if (FORBIDDEN_VOID_TAGS.has(tagName)) {
		return { piece: "", nextPos: tagEnd + 1, stripped: 1 };
	}
	if (FORBIDDEN_PAIRED_TAGS.has(tagName)) {
		if (selfClosing) return { piece: "", nextPos: tagEnd + 1, stripped: 1 };
		const closeSpan = requireCloseTagSpan(rawHtml, tagName, tagEnd + 1);
		return { piece: "", nextPos: closeSpan.end, stripped: 1 };
	}
	if (tagName === "script") {
		const hasHref = parseTagAttrs(attrs).some((a) => a.name === "href" || a.name === "xlink:href");
		if (selfClosing) {
			if (svgDepth > 0 || hasHref) return { piece: "", nextPos: tagEnd + 1, stripped: 1 };
			throw new NshHostError("SECURITY_ERROR", "Self-closing HTML <script/> tag is forbidden");
		}
		const closeSpan = requireCloseTagSpan(rawHtml, "script", tagEnd + 1);
		if (svgDepth > 0 || hasHref) return { piece: "", nextPos: closeSpan.end, stripped: 1 };
		return { piece: rawHtml.slice(openStart, closeSpan.end), nextPos: closeSpan.end, stripped: 0 };
	}
	if (tagName === "style") {
		if (selfClosing) return { piece: "", nextPos: tagEnd + 1, stripped: 1 };
		const closeSpan = requireCloseTagSpan(rawHtml, "style", tagEnd + 1);
		const cssRes = stripCssExternalRefs(rawHtml.slice(tagEnd + 1, closeSpan.start));
		const cleaned = cleanElementTag(tagName, attrs, false);
		return {
			piece: cleaned.tag + cssRes.css + rawHtml.slice(closeSpan.start, closeSpan.end),
			nextPos: closeSpan.end,
			stripped: cssRes.stripped + cleaned.stripped,
		};
	}
	return null;
}

function sanitizeMcpMarkupPreRewrite(rawHtml: string): { readonly html: string; readonly stripped: number } {
	let [out, pos, stripped, svgDepth] = ["", 0, 0, 0];
	const tokenRe = /<!--|<(\/?)([a-z][a-z0-9:-]*)(?=[\s/>])/giu;
	for (;;) {
		tokenRe.lastIndex = pos;
		const m = tokenRe.exec(rawHtml);
		if (!m) return { html: out + rawHtml.slice(pos), stripped };
		out += rawHtml.slice(pos, m.index);
		if (m[0] === "<!--") {
			const commentEnd = rawHtml.indexOf("-->", m.index + 4);
			if (commentEnd === -1) {
				throw new NshHostError("SECURITY_ERROR", "Unterminated HTML comment in MCP App document");
			}
			stripped += 1;
			pos = commentEnd + 3;
			continue;
		}
		const tagEnd = findHtmlTagEnd(rawHtml, tokenRe.lastIndex);
		if (tagEnd === -1) throw new NshHostError("SECURITY_ERROR", "Unterminated HTML tag in MCP App document");
		const [isClose, tagName] = [m[1] === "/", (m[2] ?? "").toLowerCase()];
		const attrs = rawHtml.slice(tokenRe.lastIndex, tagEnd);
		const selfClosing = !isClose && attrs.trimEnd().endsWith("/");
		if (tagName === "svg" && !selfClosing) svgDepth = Math.max(0, svgDepth + (isClose ? -1 : 1));
		if (isClose) {
			if (FORBIDDEN_PAIRED_TAGS.has(tagName)) stripped += 1;
			else out += rawHtml.slice(m.index, tagEnd + 1);
			pos = tagEnd + 1;
			continue;
		}
		const special = handleSpecialOpenTag(rawHtml, tagName, attrs, m.index, tagEnd, selfClosing, svgDepth);
		if (special) {
			out += special.piece;
			stripped += special.stripped;
			pos = special.nextPos;
			continue;
		}
		const cleaned = cleanElementTag(tagName, attrs, selfClosing);
		out += cleaned.tag;
		stripped += cleaned.stripped;
		pos = tagEnd + 1;
	}
}

function stripDisallowedMetaTags(html: string): { readonly html: string; readonly stripped: number } {
	let [out, pos, stripped] = ["", 0, 0];
	const tagRe = /<(meta|script)\b/giu;
	for (;;) {
		tagRe.lastIndex = pos;
		const m = tagRe.exec(html);
		if (!m) return { html: out + html.slice(pos), stripped };
		const tagEnd = findHtmlTagEnd(html, tagRe.lastIndex);
		if (tagEnd === -1) throw new NshHostError("SECURITY_ERROR", "Unterminated HTML tag in MCP App document");
		if ((m[1] ?? "").toLowerCase() === "script") {
			const closeSpan = requireCloseTagSpan(html, "script", tagEnd + 1);
			out += html.slice(pos, closeSpan.end);
			pos = closeSpan.end;
			continue;
		}
		const httpEquiv = parseTagAttrs(html.slice(tagRe.lastIndex, tagEnd)).find((a) => a.name === "http-equiv");
		const norm = httpEquiv
			? stripAsciiControlChars(decodeHtmlEntities(httpEquiv.value)).trim().toLowerCase()
			: "";
		out += html.slice(pos, m.index);
		if (norm === "refresh" || norm === "content-security-policy") stripped += 1;
		else out += html.slice(m.index, tagEnd + 1);
		pos = tagEnd + 1;
	}
}

function assertAllScriptsNoncedAndSafe(html: string, expectedNonce: string): void {
	const openRe = /<script\b/giu;
	let pos = 0;
	for (;;) {
		openRe.lastIndex = pos;
		const m = openRe.exec(html);
		if (!m) return;
		const tagEnd = findHtmlTagEnd(html, openRe.lastIndex);
		if (tagEnd === -1) throw new NshHostError("SECURITY_ERROR", "Un-nonced script tag (unterminated)");
		const rawAttrs = html.slice(openRe.lastIndex, tagEnd);
		const closeSpan = rawAttrs.trimEnd().endsWith("/") ? null : findCloseTagSpan(html, "script", tagEnd + 1);
		if (!closeSpan) {
			throw new NshHostError("SECURITY_ERROR", "Un-nonced script tag detected after MCP App rewrite");
		}
		const attrs = parseTagAttrs(rawAttrs);
		const nonces = attrs.filter((a) => a.name === "nonce");
		const srcs = attrs.filter((a) => a.name === "src");
		if (attrs.some((a) => a.name === "href" || a.name === "xlink:href")) {
			throw new NshHostError("SECURITY_ERROR", "External SVG script href is forbidden");
		}
		if (nonces.length !== 1 || nonces[0]?.value !== expectedNonce) {
			throw new NshHostError("SECURITY_ERROR", "Un-nonced script tag detected after MCP App rewrite");
		}
		if (srcs.length > 1 || srcs.some((s) => isExternalOrUnsafeUrl(s.value, { allowSafeDataOrBlob: false }))) {
			throw new NshHostError("SECURITY_ERROR", "External script src detected after MCP App rewrite");
		}
		pos = closeSpan.end;
	}
}

function injectIntoHead(html: string, snippet: string): string {
	const headRe = /<head\b/giu;
	const m = headRe.exec(html);
	if (!m) return `${snippet}\n${html}`;
	const end = findHtmlTagEnd(html, headRe.lastIndex);
	return end === -1 ? `${snippet}\n${html}` : `${html.slice(0, end + 1)}\n${snippet}${html.slice(end + 1)}`;
}

/** Rewrite MCP App HTML via O(n) fail-closed scanner and inject sanitized dual-theme CSS variables. */
export function renderMcpAppHtml(
	rawHtml: string,
	options: { readonly nonce: string; readonly theme: SidecarThemeTokens },
): { readonly html: string; readonly strippedTagCount: number; readonly rewrittenPdfjsCount: number } {
	const pre = sanitizeMcpMarkupPreRewrite(rawHtml);
	const rewritten = rewriteAndAssertExternalSidecarHtml(pre.html, {
		nonce: options.nonce,
		injectPreload: false,
	});
	const postMeta = stripDisallowedMetaTags(rewritten.html);
	const hasPreload = /\bsrc\s*=\s*(?:"\/preload\.js"|'\/preload\.js'|\/preload\.js(?:\s|>))/iu.test(
		postMeta.html,
	);
	const preloadTag = hasPreload
		? ""
		: `<script src="/preload.js" nonce="${escAttr(options.nonce)}"></script>`;
	const cssBody = Object.entries(sanitizeThemeVariables(options.theme.variables))
		.map(([k, v]) => `${k}:${v}`)
		.join(";");
	const styleTag = cssBody ? `<style nonce="${escAttr(options.nonce)}">:root{${cssBody}}</style>` : "";
	const headPayload = [preloadTag, styleTag].filter(Boolean).join("\n");
	const html = headPayload ? injectIntoHead(postMeta.html, headPayload) : postMeta.html;
	assertAllScriptsNoncedAndSafe(html, options.nonce);
	return {
		html,
		strippedTagCount: pre.stripped + rewritten.strippedTagCount + postMeta.stripped,
		rewrittenPdfjsCount: rewritten.rewrittenPdfjsCount,
	};
}
