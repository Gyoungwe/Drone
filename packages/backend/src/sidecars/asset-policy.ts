import { randomBytes } from "node:crypto";

export const APPROVED_SCRIPT_CDNS = [
	"https://cdn.jsdelivr.net",
	"https://esm.sh",
	"https://cdn.sheetjs.com",
] as const;

export const APPROVED_STYLE_CDNS = ["https://fonts.googleapis.com"] as const;

export type ApprovedScriptCdn = (typeof APPROVED_SCRIPT_CDNS)[number];
export type ApprovedStyleCdn = (typeof APPROVED_STYLE_CDNS)[number];
export type ApprovedCdnOrigin = ApprovedScriptCdn | ApprovedStyleCdn;

const APPROVED_SCRIPT_SET = new Set<string>(APPROVED_SCRIPT_CDNS);
const APPROVED_STYLE_SET = new Set<string>(APPROVED_STYLE_CDNS);

const LOCAL_BASE_ORIGIN = "http://127.0.0.1";
const LOCAL_BASE_URL = `${LOCAL_BASE_ORIGIN}/`;
const EXPLICIT_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/iu;
const SAFE_DATA_MEDIA_RE =
	/^data:(?:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|font\/(?:woff2?|ttf|otf)|application\/(?:font-woff2?|x-font-(?:ttf|woff)))(?:;charset=[a-z0-9._-]+)?(?:;base64)?,/iu;

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	apos: "'",
	bsol: "\\",
	colon: ":",
	commat: "@",
	equals: "=",
	gt: ">",
	hyphen: "-",
	lowbar: "_",
	lt: "<",
	nbsp: " ",
	newline: "\n",
	num: "#",
	percnt: "%",
	period: ".",
	plus: "+",
	quest: "?",
	quot: '"',
	semi: ";",
	sol: "/",
	tab: "\t",
};
const LEGACY_SEMI_OPTIONAL = new Set(["amp", "quot", "lt", "gt"]);

/** Decode numeric (`&#x..;`, `&#..;`) and common URL-relevant named HTML entities. */
export function decodeHtmlEntities(input: string): string {
	return input.replaceAll(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/giu, (full, hex, dec, named) => {
		if (hex) {
			const cp = Number.parseInt(hex, 16);
			return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
		}
		if (dec) {
			const cp = Number.parseInt(dec, 10);
			return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
		}
		if (named) {
			const key = named.toLowerCase();
			if (Object.hasOwn(NAMED_HTML_ENTITIES, key) && (full.endsWith(";") || LEGACY_SEMI_OPTIONAL.has(key))) {
				return NAMED_HTML_ENTITIES[key] ?? full;
			}
		}
		return full;
	});
}

/** Strip ASCII control characters (`0x00`-`0x1F`, `0x7F`, including `\t`, `\r`, `\n`). */
export function stripAsciiControlChars(input: string): string {
	let out = "";
	for (let i = 0; i < input.length; i += 1) {
		const code = input.charCodeAt(i);
		if (code >= 0x20 && code !== 0x7f) out += input[i];
	}
	return out;
}

/** Decode entities, strip ASCII control characters, trim, and normalize `\` to `/`. */
export function normalizeUrlForClassification(raw: string): string {
	return stripAsciiControlChars(decodeHtmlEntities(raw)).trim().replaceAll("\\", "/");
}

/**
 * Return true if a URL resolves outside `http://127.0.0.1` or uses an unsafe scheme.
 * Safe `data:` image/font and same-origin `blob:` URLs are allowed only when explicitly opted in.
 */
export function isExternalOrUnsafeUrl(
	raw: string | undefined,
	opts: { readonly allowSafeDataOrBlob?: boolean } = {},
): boolean {
	if (raw === undefined) return false;
	const norm = normalizeUrlForClassification(raw);
	if (!norm) return false;
	if (EXPLICIT_SCHEME_RE.test(norm)) {
		if (opts.allowSafeDataOrBlob && SAFE_DATA_MEDIA_RE.test(norm)) return false;
		if (opts.allowSafeDataOrBlob && /^blob:/iu.test(norm)) {
			try {
				return new URL(norm.slice(5)).origin !== LOCAL_BASE_ORIGIN;
			} catch {
				return true;
			}
		}
		try {
			return new URL(norm).origin !== LOCAL_BASE_ORIGIN;
		} catch {
			return true;
		}
	}
	try {
		return new URL(norm, LOCAL_BASE_URL).origin !== LOCAL_BASE_ORIGIN;
	} catch {
		return true;
	}
}

const BLOCKED_EXTERNAL_PATTERNS: ReadonlyArray<{
	readonly code: string;
	readonly pattern: RegExp;
	readonly reason: string;
}> = [
	{
		code: "VULNERABLE_PDFJS",
		pattern: /pdfjs-dist@3\.4\.120/iu,
		reason: "pdfjs-dist@3.4.120 is affected by GHSA-wgrm-67xf-hhpq and is forbidden",
	},
	{
		code: "BLOCKED_FONT_ORIGIN",
		pattern: /(?:https?:\/*|(?<![:\w])\/\/)fonts\.gstatic\.com/iu,
		reason: "fonts.gstatic.com preconnect/font loading is outside the 4-domain shell allowlist",
	},
	{
		code: "UNSAFE_EVAL_DIRECTIVE",
		pattern: /'unsafe-eval'|'trusted-types-eval'/iu,
		reason: "unsafe-eval is strictly forbidden under §6.5 CSP",
	},
];

export interface SidecarCspOptions {
	readonly nonce: string;
	/**
	 * Optional minimal allowlist of external CDNs ONLY for declared external compatible sidecars.
	 * Built-in open-source viewers must leave this empty so they stay 100% same-origin offline.
	 */
	readonly externalCdns?: readonly ApprovedCdnOrigin[];
}

export interface AssetPolicyViolation {
	readonly code: string;
	readonly reason: string;
}

/** Generate a fresh 128-bit random CSP nonce per HTTP response. */
export function generateCspNonce(): string {
	return randomBytes(16).toString("base64url");
}

/**
 * Build Blueprint §6.5 Content-Security-Policy header.
 * Never allows `'unsafe-eval'`, `'unsafe-inline'`, `fonts.gstatic.com`, or non-approved domains.
 */
export function buildContentSecurityPolicy(options: SidecarCspOptions): string {
	const scriptSources = ["'self'", `'nonce-${options.nonce}'`];
	const styleSources = ["'self'", `'nonce-${options.nonce}'`];

	for (const origin of options.externalCdns ?? []) {
		if (APPROVED_SCRIPT_SET.has(origin) && !scriptSources.includes(origin)) {
			scriptSources.push(origin);
		}
		if (APPROVED_STYLE_SET.has(origin) && !styleSources.includes(origin)) {
			styleSources.push(origin);
		}
	}

	return [
		"default-src 'none'",
		"base-uri 'none'",
		"object-src 'none'",
		"frame-ancestors 'none'",
		"frame-src 'none'",
		"form-action 'none'",
		`script-src ${scriptSources.join(" ")}`,
		`style-src ${styleSources.join(" ")}`,
		"font-src 'self'",
		"img-src 'self' data: blob:",
		"connect-src 'self'",
		"worker-src 'self'",
	].join("; ");
}

/** Build the complete §6.5 security response header map for a sidecar HTTP response. */
export function buildSecurityHeaders(options: SidecarCspOptions): Record<string, string> {
	return {
		"Content-Security-Policy": buildContentSecurityPolicy(options),
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
		"Cache-Control": "no-store",
		"Cross-Origin-Resource-Policy": "same-origin",
	};
}

/** Validate declared external CDN origins against the strict 4-domain shell cap. */
export function filterApprovedExternalCdns(requested: readonly string[] | undefined): ApprovedCdnOrigin[] {
	if (!requested || requested.length === 0) return [];
	const out: ApprovedCdnOrigin[] = [];
	for (const raw of requested) {
		const trimmed = raw.trim();
		if (
			(APPROVED_SCRIPT_SET.has(trimmed) || APPROVED_STYLE_SET.has(trimmed)) &&
			!out.includes(trimmed as ApprovedCdnOrigin)
		) {
			out.push(trimmed as ApprovedCdnOrigin);
		}
	}
	return out;
}

/** Inspect HTML content (raw + entity-decoded/normalized) for prohibited external dependencies. */
export function auditHtmlAssetPolicy(html: string): AssetPolicyViolation[] {
	const decoded = decodeHtmlEntities(html);
	const normalized = stripAsciiControlChars(decoded).replaceAll("\\", "/");
	const variants = [html, decoded, normalized];
	const violations: AssetPolicyViolation[] = [];
	for (const rule of BLOCKED_EXTERNAL_PATTERNS) {
		if (variants.some((v) => rule.pattern.test(v))) {
			violations.push({ code: rule.code, reason: rule.reason });
		}
	}
	return violations;
}

/** Find the closing `>` of an HTML opening tag, honoring HTML5 quoted attribute values (strictly O(n)). */
export function findHtmlTagEnd(html: string, from: number): number {
	let quote: string | null = null;
	let expectVal = false;
	for (let i = from; i < html.length; i += 1) {
		const ch = html[i];
		if (quote) {
			if (ch === quote) quote = null;
		} else if (expectVal && (ch === '"' || ch === "'")) {
			quote = ch;
			expectVal = false;
		} else if (ch === ">") {
			return i;
		} else if (ch === "=") {
			expectVal = true;
		} else if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r" && ch !== "\f") {
			expectVal = false;
		}
	}
	return -1;
}

/** Replace matching HTML opening tags using quote-aware O(n) scanning (immune to quoted `>` and ReDoS). */
export function replaceHtmlOpenTags(
	html: string,
	openRe: RegExp,
	replacer: (fullTag: string, tagName: string, attrs: string) => string,
): string {
	let out = "";
	let pos = 0;
	for (;;) {
		openRe.lastIndex = pos;
		const m = openRe.exec(html);
		if (!m) return out + html.slice(pos);
		const tagEnd = findHtmlTagEnd(html, openRe.lastIndex);
		if (tagEnd === -1) throw new Error("SECURITY_ERROR: Unterminated HTML tag in external sidecar document");
		out += html.slice(pos, m.index);
		const fullTag = html.slice(m.index, tagEnd + 1);
		const attrs = html.slice(openRe.lastIndex, tagEnd);
		out += replacer(fullTag, m[1] ?? "", attrs);
		pos = tagEnd + 1;
	}
}

/** Strip disallowed preconnect/dns-prefetch tags (e.g. fonts.gstatic.com or any external origin) from HTML. */
export function stripDisallowedPreconnects(html: string): string {
	return replaceHtmlOpenTags(html, /<(link)\b/giu, (tag) => {
		const normTag = stripAsciiControlChars(decodeHtmlEntities(tag)).replaceAll("\\", "/");
		const isPreconnect =
			/\brel\s*=\s*(?:"[^"]*\b(?:preconnect|dns-prefetch)\b[^"]*"|'[^']*\b(?:preconnect|dns-prefetch)\b[^']*'|(?:preconnect|dns-prefetch)\b)/iu.test(
				normTag,
			);
		if (!isPreconnect) return tag;
		const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'`]+))/iu.exec(normTag);
		const hrefVal = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3];
		return !hrefVal || isExternalOrUnsafeUrl(hrefVal, { allowSafeDataOrBlob: false }) ? "" : tag;
	});
}
