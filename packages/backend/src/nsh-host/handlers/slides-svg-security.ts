const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/iu;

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
		.replaceAll(/\/\*[\s\S]*?\*\//gu, "")
		.replaceAll(/\\([0-9a-fA-F]{1,6})\s?/gu, (_, hex: string) => {
			const cp = Number.parseInt(hex, 16);
			return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
		})
		.replaceAll(/\\([^\n\r\f0-9a-fA-F])/gu, "$1")
		.replaceAll(/[\p{Cc}]+/gu, "");
}

export function findUnsafeStyleReason(styleText: string): string | null {
	const cleaned = normalizeCssText(styleText);
	const compact = cleaned.replaceAll(/\s+/gu, "").toLowerCase();
	if (compact.includes("@import")) return "Blocked @import in SVG style";
	if (compact.includes("javascript:") || compact.includes("vbscript:"))
		return "Blocked script URI in SVG style";
	const lower = cleaned.toLowerCase();
	let pos = 0;
	while (pos < lower.length) {
		const idx = lower.indexOf("url(", pos);
		if (idx < 0) break;
		const close = cleaned.indexOf(")", idx + 4);
		const inner = (close < 0 ? cleaned.slice(idx + 4) : cleaned.slice(idx + 4, close))
			.trim()
			.replaceAll(/^["']|["']$/gu, "")
			.trim();
		if (inner && !inner.startsWith("#") && !SAFE_DATA_IMAGE_RE.test(inner)) {
			return `Blocked external url() in SVG style: ${inner.slice(0, 64)}`;
		}
		pos = close < 0 ? lower.length : close + 1;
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
