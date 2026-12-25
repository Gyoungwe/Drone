const MAX_ENTRY_TEXT_BYTES = 8 * 1024;
const MAX_PRESCAN_CHARS = MAX_ENTRY_TEXT_BYTES * 2;
const SAFE_HTTPS_URL_RE = /^https:\/\/[^\s<>"&]+$/i;
const REF_LINK_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s*(\S+)/;

export function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let out = text;
	while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
		out = out.slice(0, Math.max(0, out.length - Math.ceil((Buffer.byteLength(out, "utf8") - maxBytes) / 2)));
	}
	const lastCode = out.length > 0 ? out.charCodeAt(out.length - 1) : 0;
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) out = out.slice(0, -1);
	return out.trimEnd();
}

function decodeHtmlEntitiesForCheck(value: string): string {
	return value
		.replaceAll(/&colon;/gi, ":")
		.replaceAll(/&#x([0-9a-f]{1,6});?/gi, (_, hex: string) => {
			const code = Number.parseInt(hex, 16);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
		})
		.replaceAll(/&#([0-9]{1,7});?/g, (_, dec: string) => {
			const code = Number.parseInt(dec, 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
		});
}

function isSafeHttpsHref(rawHref: string): boolean {
	const trimmed = rawHref.trim().replaceAll(/^<|>$/g, "");
	if (!SAFE_HTTPS_URL_RE.test(trimmed)) return false;
	const decoded = decodeHtmlEntitiesForCheck(trimmed);
	return /^https:\/\//i.test(decoded) && !/\b(?:javascript|vbscript|data|file):/i.test(decoded);
}

/** Remove `<tag>...</tag>` blocks for dangerous containers linearly (ReDoS-safe). */
function stripDangerousBlocks(input: string): string {
	let text = input;
	for (const tag of ["script", "style", "iframe", "object", "embed"]) {
		const openNeedle = `<${tag}`;
		const closeNeedle = `</${tag}`;
		for (let pass = 0; pass < 64; pass += 1) {
			const lower = text.toLowerCase();
			const start = lower.indexOf(openNeedle);
			if (start === -1) break;
			const closeIdx = lower.indexOf(closeNeedle, start + openNeedle.length);
			if (closeIdx === -1) {
				const openEnd = text.indexOf(">", start + openNeedle.length);
				const cutEnd = openEnd !== -1 ? openEnd + 1 : text.length;
				text = text.slice(0, start) + text.slice(cutEnd);
				continue;
			}
			const closeEnd = text.indexOf(">", closeIdx + closeNeedle.length);
			text = closeEnd === -1 ? text.slice(0, start) : text.slice(0, start) + text.slice(closeEnd + 1);
		}
	}
	return text;
}

/** Strictly O(n) fixed-point HTML tag stripping (tracks `noMoreClose` to avoid O(n^2)). */
function stripHtmlTagsFixedPoint(input: string): string {
	let prev = input;
	for (let pass = 0; pass < 12; pass += 1) {
		if (!prev.includes("<") || !prev.includes(">")) return prev;
		let next = "";
		let i = 0;
		let noMoreClose = false;
		while (i < prev.length) {
			if (!noMoreClose && prev[i] === "<") {
				const close = prev.indexOf(">", i + 1);
				if (close === -1) {
					noMoreClose = true;
				} else {
					const inner = prev.slice(i + 1, close);
					if (/^[!/a-zA-Z?]/.test(inner.trimStart())) {
						i = close + 1;
						continue;
					}
				}
			}
			next += prev[i];
			i += 1;
		}
		if (next === prev) return next;
		prev = next;
	}
	return prev;
}

/** Strictly O(n) inline markdown link + reference link definition sanitizer (https:// only). */
function sanitizeMarkdownLinks(input: string): string {
	let out = "";
	let i = 0;
	let noMoreBracket = false;
	while (i < input.length) {
		if (!noMoreBracket && input[i] === "[") {
			const closeBracket = input.indexOf("]", i + 1);
			if (closeBracket === -1) {
				noMoreBracket = true;
			} else if (input[closeBracket + 1] === "(") {
				const closeParen = input.indexOf(")", closeBracket + 2);
				if (closeParen !== -1) {
					const label = input.slice(i + 1, closeBracket);
					const href = (
						input
							.slice(closeBracket + 2, closeParen)
							.trim()
							.split(/\s+/)[0] ?? ""
					).trim();
					out += isSafeHttpsHref(href) ? `[${label}](${href})` : label;
					i = closeParen + 1;
					continue;
				}
			}
		}
		out += input[i];
		i += 1;
	}
	return out
		.split("\n")
		.filter((line) => {
			const match = REF_LINK_DEF_RE.exec(line);
			if (!match?.[1]) return true;
			return isSafeHttpsHref(match[1]);
		})
		.join("\n");
}

/**
 * Idempotently sanitizes untrusted changelog Markdown for read-only display in O(n) time:
 * strips raw HTML tags/blocks, entity-encoded schemes, reference links, and non-`https://` links.
 */
export function sanitizeChangelogMarkdown(raw: string): string {
	const normalized = String(raw ?? "")
		.slice(0, MAX_PRESCAN_CHARS)
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n")
		.replaceAll("\0", "");
	const withoutBlocks = stripDangerousBlocks(normalized);
	const withoutTags = stripHtmlTagsFixedPoint(withoutBlocks);
	const safeLinks = sanitizeMarkdownLinks(withoutTags);
	const withoutUnsafeSchemes = safeLinks
		.replaceAll(/\b(?:javascript|vbscript|data|file)\s*(?::|&colon;|&#0*58;|&#x0*3a;)/gi, "")
		.replaceAll(/&#x0*6a;avascript:/gi, "")
		.replaceAll(/&#0*106;avascript:/gi, "");
	return truncateUtf8(withoutUnsafeSchemes.trim(), MAX_ENTRY_TEXT_BYTES);
}
