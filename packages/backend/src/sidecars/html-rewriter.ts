import { NshHostError } from "../nsh-host/types";
import { type AssetPolicyViolation, auditHtmlAssetPolicy, stripDisallowedPreconnects } from "./asset-policy";
import { OFFLINE_PDFJS_SCRIPT_URL, OFFLINE_PDFJS_WORKER_URL } from "./viewers/offline-pdfjs-assets";

const PDFJS_W_RE =
	/https?:\/\/[^"'`\s<>]*pdfjs-dist(?:@[^/"'`\s<>]+)?\/[^"'`\s<>]*pdf\.worker(?:\.min)?\.m?js(?:\?[^"'`\s<>]*)?/giu;
const PDFJS_M_RE =
	/https?:\/\/[^"'`\s<>]*pdfjs-dist(?:@[^/"'`\s<>]+)?\/[^"'`\s<>]*pdf(?:\.min)?\.m?js(?:\?[^"'`\s<>]*)?/giu;
const PDFJS_VULN_RE = /https?:\/\/[^"'`\s<>]*pdfjs-dist@3\.4\.120[^"'`\s<>]*/giu;
const BARE_VULN_RE = /pdfjs-dist@3\.4\.120/giu;
const NL = String.raw`https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$))`;
const EXT_LINK_RE = new RegExp(`<link\\b[^>]*href=["']${NL}[^"']*["'][^>]*>`, "giu");
const EXT_SCRIPT_RE = new RegExp(`<script\\b[^>]*\\bsrc=["']${NL}[^"']*["'][^>]*>\\s*<\\/script>`, "giu");
const IMPORTMAP_RE = /<script\b([^>]*\btype=["']importmap["'][^>]*)>([\s\S]*?)<\/script>/giu;
const EXT_CSS_IMP_RE = new RegExp(
	`@import\\s+(?:url\\(\\s*)?["']?${NL}[^"')\\s;]+["']?\\s*\\)?[^;]*;`,
	"giu",
);
const EXT_FONT_URL_RE =
	/url\(\s*["']?https?:\/\/(?:fonts\.gstatic|fonts\.googleapis)\.com[^"')]*["']?\s*\)/giu;
const BAD_CDN_RE =
	/https?:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|esm\.sh|cdn\.sheetjs\.com|unpkg\.com|cdnjs\.cloudflare\.com)\b/giu;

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
const isLoopback = (raw: string) =>
	/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/iu.test(raw.trim());

function rewriteImportMapJson(rawJson: string): { readonly json: string; readonly stripped: number } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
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
			if (/pdfjs-dist/iu.test(k) || /pdfjs-dist/iu.test(v)) {
				clean[k] = /worker/iu.test(v) ? OFFLINE_PDFJS_WORKER_URL : OFFLINE_PDFJS_SCRIPT_URL;
			} else if (/^https?:\/\//iu.test(v) && !isLoopback(v)) {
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
		out = out.replaceAll(/<(script|style)\b(?![^>]*\bnonce=)([^>]*)>/giu, `<$1 nonce="${sn}"$2>`);
	}
	if (opts.injectPreload && !/src=["']\/preload\.js["']/iu.test(out)) {
		const tag = `<script src="/preload.js"${opts.nonce ? ` nonce="${escAttr(opts.nonce)}"` : ""}></script>`;
		out = /<head\b[^>]*>/iu.test(out)
			? out.replace(/<head\b[^>]*>/iu, (m) => `${m}\n${tag}`)
			: `${tag}\n${out}`;
	}
	return out;
}

export const findDisallowedExternalAssetUrls = (html: string): string[] => [
	...new Set((html.match(BAD_CDN_RE) ?? []).map((m) => m.toLowerCase())),
];

export function rewriteExternalSidecarHtml(
	rawHtml: string,
	opts: RewriteExternalHtmlOptions = {},
): RewriteExternalHtmlResult {
	let [rewrittenPdfjsCount, strippedTagCount] = [0, 0];
	const rep = (src: string, re: RegExp, target: string, pdf: boolean): string =>
		src.replaceAll(re, () => {
			if (pdf) rewrittenPdfjsCount += 1;
			else strippedTagCount += 1;
			return target;
		});
	let html = stripDisallowedPreconnects(rawHtml);
	html = rep(html, PDFJS_W_RE, OFFLINE_PDFJS_WORKER_URL, true);
	html = rep(html, PDFJS_M_RE, OFFLINE_PDFJS_SCRIPT_URL, true);
	html = rep(html, PDFJS_VULN_RE, OFFLINE_PDFJS_SCRIPT_URL, true);
	html = rep(html, BARE_VULN_RE, "pdfjs-offline", true);
	html = html.replaceAll(IMPORTMAP_RE, (_m, attrs: string, body: string) => {
		const res = rewriteImportMapJson(body);
		strippedTagCount += res.stripped;
		return `<script${attrs}>${res.json}</script>`;
	});
	html = rep(html, EXT_LINK_RE, "", false);
	html = rep(html, EXT_SCRIPT_RE, "", false);
	html = rep(html, EXT_CSS_IMP_RE, "", false);
	html = rep(html, EXT_FONT_URL_RE, "none", false);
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
