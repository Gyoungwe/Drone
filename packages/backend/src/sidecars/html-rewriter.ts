import { NshHostError } from "../nsh-host/types";
import {
	type AssetPolicyViolation,
	auditHtmlAssetPolicy,
	decodeHtmlEntities,
	isExternalOrUnsafeUrl,
	normalizeUrlForClassification,
	stripAsciiControlChars,
	stripDisallowedPreconnects,
} from "./asset-policy";
import { parseSafeJson } from "./viewers/citations-file-loader";
import { OFFLINE_PDFJS_SCRIPT_URL, OFFLINE_PDFJS_WORKER_URL } from "./viewers/offline-pdfjs-assets";

const PDFJS_W_RE =
	/(?:https?:\/\/|(?<![:\w])\/\/)[^"'`\s<>]*pdfjs-dist(?:@[^/"'`\s<>]+)?\/[^"'`\s<>]*pdf\.worker(?:\.min)?\.m?js(?:\?[^"'`\s<>]*)?/giu;
const PDFJS_M_RE =
	/(?:https?:\/\/|(?<![:\w])\/\/)[^"'`\s<>]*pdfjs-dist(?:@[^/"'`\s<>]+)?\/[^"'`\s<>]*pdf(?:\.min)?\.m?js(?:\?[^"'`\s<>]*)?/giu;
const PDFJS_VULN_RE = /(?:https?:\/\/|(?<![:\w])\/\/)[^"'`\s<>]*pdfjs-dist@3\.4\.120[^"'`\s<>]*/giu;
const BARE_VULN_RE = /pdfjs-dist@3\.4\.120/giu;
const LINK_TAG_RE = /<link\b[^>]*>/giu;
const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu;
const HREF_ATTR_GLOBAL_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'`]+))/giu;
const SRC_ATTR_GLOBAL_RE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'`]+))/giu;
const HAS_HREF_ATTR_RE = /\bhref\s*=/iu;
const HAS_SRC_ATTR_RE = /\bsrc\s*=/iu;
const IMPORTMAP_ATTR_RE = /\btype\s*=\s*(?:"importmap"|'importmap'|importmap(?:\s|$))/iu;
const CSS_IMPORT_RE =
	/@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s)"';<>]+))\s*\)?[^;<]*(?:;|(?=<\/style>|$))/giu;
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)"'<>]+))\s*\)/giu;
const BAD_CDN_RE =
	/(?:https?:\/*|(?<![:\w])\/\/)(?:fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|esm\.sh|cdn\.sheetjs\.com|unpkg\.com|cdnjs\.cloudflare\.com)\b/giu;

export type RewriteExternalHtmlOptions = { readonly nonce?: string; readonly injectPreload?: boolean };
export type RewriteExternalHtmlResult = {
	readonly html: string;
	readonly rewrittenPdfjsCount: number;
	readonly strippedTagCount: number;
	readonly policyViolations: readonly AssetPolicyViolation[];
	readonly remainingExternalCdns: readonly string[];
};

const ESC_MAP: Readonly<Record<string, string>> = {
	"&": "&amp;",
	'"': "&quot;",
	"'": "&#39;",
	"<": "&lt;",
	">": "&gt;",
};
const escAttr = (v: string) => v.replaceAll(/[&"'<>]/gu, (c) => ESC_MAP[c] ?? c);
const decodeCssEscapes = (raw: string): string =>
	raw.replaceAll(/\\([0-9a-f]{1,6})\s?/giu, (full, hex: string) => {
		const cp = Number.parseInt(hex, 16);
		return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
	});
const isExternalCssUrl = (raw: string | undefined): boolean =>
	isExternalOrUnsafeUrl(raw, { allowSafeDataOrBlob: true }) ||
	Boolean(raw?.includes("\\") && isExternalOrUnsafeUrl(decodeCssEscapes(raw), { allowSafeDataOrBlob: true }));
const extractAttrMatches = (attrs: string, re: RegExp): string[] =>
	[...attrs.matchAll(re)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
const isVerifiedSameOriginScriptSrc = (raw: string | undefined): boolean => {
	if (raw === undefined) return false;
	const norm = normalizeUrlForClassification(raw);
	return Boolean(norm) && !isExternalOrUnsafeUrl(raw, { allowSafeDataOrBlob: false });
};
const canStampScriptNonce = (attrs: string): boolean => {
	if (!HAS_SRC_ATTR_RE.test(attrs)) return true;
	const srcs = extractAttrMatches(attrs, SRC_ATTR_GLOBAL_RE);
	return srcs.length === 1 && isVerifiedSameOriginScriptSrc(srcs[0]);
};

function rewriteImportMapJson(rawJson: string): { readonly json: string; readonly stripped: number } {
	let parsed: unknown;
	try {
		parsed = parseSafeJson(rawJson, "importmap");
	} catch {
		return { json: '{"imports":{}}', stripped: 1 };
	}
	const imp =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as { imports?: unknown }).imports
			: null;
	const clean: Record<string, string> = {};
	let stripped = 0;
	if (imp && typeof imp === "object" && !Array.isArray(imp)) {
		for (const [k, v] of Object.entries(imp as Record<string, unknown>)) {
			if (typeof v !== "string") continue;
			const norm = normalizeUrlForClassification(v);
			if (/pdfjs-dist/iu.test(k) || /pdfjs-dist/iu.test(norm)) {
				clean[k] = /worker/iu.test(norm) ? OFFLINE_PDFJS_WORKER_URL : OFFLINE_PDFJS_SCRIPT_URL;
			} else if (isExternalOrUnsafeUrl(v, { allowSafeDataOrBlob: false })) {
				stripped += 1;
			} else {
				clean[k] = v;
			}
		}
	}
	return { json: JSON.stringify({ imports: clean }), stripped };
}

function applyNonceAndPreload(html: string, opts: RewriteExternalHtmlOptions): string {
	let out = html;
	if (opts.nonce) {
		const sn = escAttr(opts.nonce);
		out = out.replaceAll(/<(script|style)\b([^>]*)>/giu, (full, tag: string, attrs: string) => {
			if (/\bnonce\s*=/iu.test(attrs)) return full;
			if (tag.toLowerCase() === "script" && !canStampScriptNonce(attrs)) return full;
			return `<${tag} nonce="${sn}"${attrs}>`;
		});
	}
	if (
		opts.injectPreload &&
		!/\bsrc\s*=\s*(?:"\/preload\.js"|'\/preload\.js'|\/preload\.js(?:\s|>))/iu.test(out)
	) {
		const tag = `<script src="/preload.js"${opts.nonce ? ` nonce="${escAttr(opts.nonce)}"` : ""}></script>`;
		out = /<head\b[^>]*>/iu.test(out)
			? out.replace(/<head\b[^>]*>/iu, (m) => `${m}\n${tag}`)
			: `${tag}\n${out}`;
	}
	return out;
}

export const findDisallowedExternalAssetUrls = (html: string): string[] => {
	const decoded = decodeHtmlEntities(html);
	const normalized = stripAsciiControlChars(decoded).replaceAll("\\", "/");
	const hits = new Set<string>();
	for (const candidate of [html, decoded, normalized]) {
		for (const m of candidate.match(BAD_CDN_RE) ?? []) hits.add(m.toLowerCase());
	}
	return [...hits];
};

export function rewriteExternalSidecarHtml(
	rawHtml: string,
	opts: RewriteExternalHtmlOptions = {},
): RewriteExternalHtmlResult {
	let [rewrittenPdfjsCount, strippedTagCount] = [0, 0];
	const repPdf = (src: string, re: RegExp, target: string): string =>
		src.replaceAll(re, () => {
			rewrittenPdfjsCount += 1;
			return target;
		});
	let html = stripDisallowedPreconnects(rawHtml);
	html = repPdf(html, PDFJS_W_RE, OFFLINE_PDFJS_WORKER_URL);
	html = repPdf(html, PDFJS_M_RE, OFFLINE_PDFJS_SCRIPT_URL);
	html = repPdf(html, PDFJS_VULN_RE, OFFLINE_PDFJS_SCRIPT_URL);
	html = repPdf(html, BARE_VULN_RE, "pdfjs-offline");
	html = html.replaceAll(LINK_TAG_RE, (tag) => {
		if (!HAS_HREF_ATTR_RE.test(tag)) return tag;
		const hrefs = extractAttrMatches(tag, HREF_ATTR_GLOBAL_RE);
		if (hrefs.length === 0 || hrefs.some((h) => isExternalOrUnsafeUrl(h, { allowSafeDataOrBlob: true }))) {
			strippedTagCount += 1;
			return "";
		}
		return tag;
	});
	html = html.replaceAll(SCRIPT_TAG_RE, (full, attrs: string, body: string) => {
		if (IMPORTMAP_ATTR_RE.test(attrs)) {
			const res = rewriteImportMapJson(body);
			strippedTagCount += res.stripped;
			return `<script${attrs}>${res.json}</script>`;
		}
		if (HAS_SRC_ATTR_RE.test(attrs)) {
			const srcs = extractAttrMatches(attrs, SRC_ATTR_GLOBAL_RE);
			if (srcs.length === 0 || srcs.some((s) => isExternalOrUnsafeUrl(s, { allowSafeDataOrBlob: false }))) {
				strippedTagCount += 1;
				return "";
			}
		}
		return full;
	});
	html = html.replaceAll(CSS_IMPORT_RE, (full, q1: string, q2: string, q3: string) => {
		if (!isExternalCssUrl(q1 ?? q2 ?? q3)) return full;
		strippedTagCount += 1;
		return "";
	});
	html = html.replaceAll(CSS_URL_RE, (full, q1: string, q2: string, q3: string) => {
		if (!isExternalCssUrl(q1 ?? q2 ?? q3)) return full;
		strippedTagCount += 1;
		return "none";
	});
	html = applyNonceAndPreload(html, opts);
	const [policyViolations, remainingExternalCdns] = [
		auditHtmlAssetPolicy(html),
		findDisallowedExternalAssetUrls(html),
	];
	return { html, rewrittenPdfjsCount, strippedTagCount, policyViolations, remainingExternalCdns };
}

export function rewriteAndAssertExternalSidecarHtml(
	rawHtml: string,
	opts: RewriteExternalHtmlOptions = {},
): RewriteExternalHtmlResult {
	const res = rewriteExternalSidecarHtml(rawHtml, opts);
	if (res.policyViolations.length || res.remainingExternalCdns.length) {
		const msgs = [
			...res.policyViolations.map((v) => `${v.code}: ${v.reason}`),
			...res.remainingExternalCdns.map((u) => `DISALLOWED_CDN: ${u}`),
		];
		throw new NshHostError("SECURITY_ERROR", `External HTML failed asset policy: ${msgs.join("; ")}`);
	}
	return res;
}
