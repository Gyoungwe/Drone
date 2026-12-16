import type { LiteratureRecord, LiteratureSuggestedMetadata } from "../types";

const XML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const ATTR_PAIR_SRC = "(?:\\s+[a-zA-Z_:][a-zA-Z0-9:._-]*\\s*=\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s\"'=<>`]+))*";
const BLOCK_TAG_NAME_SRC =
	"(?:(?:jats|mml|xml):)?(?:p|sec|title|div|section|article|header|footer|h[1-6]|ul|ol|li|blockquote|tr|table|abstract|list|list-item|def-list|def-item)";
const INLINE_TAG_NAME_SRC =
	"(?:(?:jats|mml|xlink|xml|tex|dc|prism):[a-zA-Z][a-zA-Z0-9:._-]*|i|em|b|strong|u|s|del|ins|sub|sup|span|a|code|kbd|samp|var|tt|small|big|mark|abbr|cite|q|dfn|time|ruby|rt|rp|bdi|bdo|wbr|font|italic|bold|underline|monospace|sc|roman|sans-serif|overline|strike|styled-content|named-content|ext-link|uri|xref|inline-formula|disp-formula|tex-math|alternatives|email|label|caption|fn|term|def|fig|table-wrap|thead|tbody|tfoot|td|th|colgroup|col|img|hr|pre|math|mi|mo|mn|ms|mtext|mrow|msup|msub|msubsup|mfrac|msqrt|mroot|mstyle|mfenced|mtable|mtr|mtd|semantics|annotation|inf)";
const BLOCK_TAG_RE = new RegExp(
	`<(?:${BLOCK_TAG_NAME_SRC}${ATTR_PAIR_SRC}\\s*\\/?|/${BLOCK_TAG_NAME_SRC}\\s*)>`,
	"gi",
);
const LINE_BREAK_TAG_RE = /<br\s*\/?>/gi;
const INLINE_TAG_RE = new RegExp(
	`<(?:${INLINE_TAG_NAME_SRC}${ATTR_PAIR_SRC}\\s*\\/?|/${INLINE_TAG_NAME_SRC}\\s*)>`,
	"gi",
);
const DOUBLE_ENCODED_TAG_RE = new RegExp(
	`<(?:${BLOCK_TAG_NAME_SRC}|${INLINE_TAG_NAME_SRC}|br)(?:\\s*\\/?>|\\s+[a-zA-Z_:])|<\\/(?:${BLOCK_TAG_NAME_SRC}|${INLINE_TAG_NAME_SRC})\\s*>`,
	"i",
);
const NUMERIC_ENTITY_RE = /&#(?:x([0-9a-fA-F]+)|(\d+));/g;
const NAMED_ENTITY_RE = /&([a-zA-Z][a-zA-Z0-9]+);/g;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	thinsp: " ",
	ensp: " ",
	emsp: " ",
	hairsp: "",
	ndash: "–",
	mdash: "—",
	minus: "−",
	times: "×",
	plusmn: "±",
	deg: "°",
	micro: "µ",
	alpha: "α",
	beta: "β",
	gamma: "γ",
	delta: "δ",
	epsilon: "ε",
	zeta: "ζ",
	eta: "η",
	theta: "θ",
	kappa: "κ",
	lambda: "λ",
	mu: "μ",
	nu: "ν",
	pi: "π",
	rho: "ρ",
	sigma: "σ",
	tau: "τ",
	phi: "φ",
	chi: "χ",
	psi: "ψ",
	omega: "ω",
	le: "≤",
	ge: "≥",
	ne: "≠",
	approx: "≈",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	hellip: "…",
	copy: "©",
	reg: "®",
};

const SECTION_HEADING_RE =
	/^(?:Abstract|Background|Introduction|Objectives?|Purpose|Aims?|Methods?|Materials\s+and\s+Methods|Results?|Findings?|Discussion|Conclusions?|Significance|Importance|Summary|Funding|Trial\s+Registration|摘要|背景|目的|方法|材料与方法|结果|讨论|结论)(?:\s*[:：]|$)/i;
const LIST_ITEM_RE = /^(?:[•●▪◦‣*-]\s+|\d+[.)]\s+)/;
const SENTENCE_END_RE = /[.!?。！？:：]$/;
const ATTACH_PREV_END_RE = /[/([–—‐-]$/;
const ATTACH_NEXT_START_RE = /^[/)\],.;:%]/;
const SHORT_SYMBOL_TOKEN_RE = /^[A-Za-z0-9α-ωΑ-Ω/+−–—‐-]{1,3}$/;
const SUB_SUP_CONTINUATION_RE = /^(?:[a-z]{1,2}|\d{1,3}[+-]?|[+-])$/;
const BASE_SYMBOL_END_RE = /(?:^|[\s(/[-])([A-Za-z]{1,2})$/;
const COMMON_SHORT_WORDS = new Set([
	"of",
	"in",
	"is",
	"to",
	"as",
	"at",
	"by",
	"on",
	"or",
	"an",
	"be",
	"we",
	"it",
	"no",
	"so",
	"do",
	"if",
	"up",
	"he",
	"me",
	"my",
	"us",
]);

export function decodeHtmlEntities(input: string): string {
	if (!input.includes("&")) return input;
	const decodedNumeric = input.replaceAll(NUMERIC_ENTITY_RE, (full, hex?: string, dec?: string) => {
		const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
		if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
			return full;
		}
		if (code < 0x20 && code !== 0x09 && code !== 0x0a) return " ";
		try {
			return String.fromCodePoint(code);
		} catch {
			return full;
		}
	});
	return decodedNumeric.replaceAll(NAMED_ENTITY_RE, (full, name: string) => {
		const hit = NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()];
		return hit !== undefined ? hit : full;
	});
}

function stripTagsPreservingBlocks(input: string): string {
	let text = input.replaceAll(XML_COMMENT_RE, "");
	text = text.replaceAll(BLOCK_TAG_RE, "\n\n");
	text = text.replaceAll(LINE_BREAK_TAG_RE, "\n");
	text = text.replaceAll(INLINE_TAG_RE, "");
	text = decodeHtmlEntities(text);
	// Handle double-encoded JATS/HTML formatting tags (e.g. &lt;i&gt;fmd&lt;/i&gt;)
	if (DOUBLE_ENCODED_TAG_RE.test(text)) {
		text = text
			.replaceAll(BLOCK_TAG_RE, "\n\n")
			.replaceAll(LINE_BREAK_TAG_RE, "\n")
			.replaceAll(INLINE_TAG_RE, "");
	}
	return text;
}

function isSubSupAttachment(prev: string, next: string): boolean {
	const base = BASE_SYMBOL_END_RE.exec(prev)?.[1];
	if (!base) return false;
	if (base === "a" || base === "I") return false;
	if (COMMON_SHORT_WORDS.has(base.toLowerCase()) || COMMON_SHORT_WORDS.has(next.toLowerCase())) {
		return false;
	}
	if (/^[A-Z]$/.test(next)) return /^[dpkmA-Z]$/.test(base);
	return SUB_SUP_CONTINUATION_RE.test(next);
}

function shouldAttachWithoutSpace(prev: string, next: string, inShortRun: boolean): boolean {
	if (!prev || !next) return true;
	if (ATTACH_PREV_END_RE.test(prev) || ATTACH_NEXT_START_RE.test(next)) return true;
	if (inShortRun && isSubSupAttachment(prev, next)) return true;
	return false;
}

function joinInlineFragments(fragments: readonly string[]): string {
	let out = "";
	for (let i = 0; i < fragments.length; i += 1) {
		const part = fragments[i] ?? "";
		if (!part) continue;
		if (!out) {
			out = part;
			continue;
		}
		const prev = fragments[i - 1] ?? "";
		const next = fragments[i + 1] ?? "";
		const inShortRun =
			SHORT_SYMBOL_TOKEN_RE.test(prev) &&
			SHORT_SYMBOL_TOKEN_RE.test(part) &&
			(prev.length <= 2 || part.length <= 2 || SHORT_SYMBOL_TOKEN_RE.test(next));
		const sep = shouldAttachWithoutSpace(out, part, inShortRun) ? "" : " ";
		out += `${sep}${part}`;
	}
	return out.replaceAll(/[ \t]{2,}/g, " ").trim();
}

function isIsolatedInlineFragment(segment: string): boolean {
	if (!segment) return false;
	if (SECTION_HEADING_RE.test(segment) || LIST_ITEM_RE.test(segment)) return false;
	if (SENTENCE_END_RE.test(segment) && (segment.length > 4 || /[\u4e00-\u9fff]/.test(segment))) {
		return false;
	}
	if (segment.length <= 4 && !/[\u4e00-\u9fff]{2,}/.test(segment)) return true;
	if (segment.length <= 24 && /^[a-z0-9/)\],.;:%]/.test(segment)) return true;
	return false;
}

function collapseBrokenLinesInBlock(block: string): string {
	const rawLines = block
		.split("\n")
		.map((line) => line.replaceAll(/[ \t]+/g, " ").trim())
		.filter(Boolean);
	if (rawLines.length <= 1) return rawLines[0] ?? "";
	const paragraphs: string[] = [];
	let current: string[] = [];
	const flush = () => {
		if (current.length) {
			paragraphs.push(joinInlineFragments(current));
			current = [];
		}
	};
	for (const line of rawLines) {
		if (current.length > 0 && (SECTION_HEADING_RE.test(line) || LIST_ITEM_RE.test(line))) {
			flush();
		}
		current.push(line);
	}
	flush();
	return paragraphs.join("\n\n");
}

function foldIsolatedParagraphs(paragraphs: readonly string[]): string[] {
	const merged: string[] = [];
	let i = 0;
	while (i < paragraphs.length) {
		const cur = paragraphs[i] ?? "";
		if (!cur) {
			i += 1;
			continue;
		}
		const prev = merged.at(-1);
		const prevIncomplete =
			prev !== undefined && !SENTENCE_END_RE.test(prev) && !SECTION_HEADING_RE.test(prev);
		if (
			prev !== undefined &&
			(isIsolatedInlineFragment(cur) || (prevIncomplete && !SECTION_HEADING_RE.test(cur)))
		) {
			const group = [prev, cur];
			let j = i + 1;
			while (j < paragraphs.length) {
				const cand = paragraphs[j] ?? "";
				const last = group.at(-1) ?? "";
				if (
					isIsolatedInlineFragment(cand) ||
					(!SENTENCE_END_RE.test(last) && !SECTION_HEADING_RE.test(cand))
				) {
					group.push(cand);
					j += 1;
					if (SENTENCE_END_RE.test(cand) && cand.length > 24) break;
				} else {
					break;
				}
			}
			merged[merged.length - 1] = joinInlineFragments(group);
			i = j;
			continue;
		}
		merged.push(cur);
		i += 1;
	}
	return merged;
}

export function cleanLiteratureTitle(raw: string): string {
	if (!raw) return "";
	let text = raw.replaceAll(XML_COMMENT_RE, "");
	text = text.replaceAll(BLOCK_TAG_RE, " ").replaceAll(LINE_BREAK_TAG_RE, " ").replaceAll(INLINE_TAG_RE, "");
	text = decodeHtmlEntities(text);
	if (DOUBLE_ENCODED_TAG_RE.test(text)) {
		text = text
			.replaceAll(BLOCK_TAG_RE, " ")
			.replaceAll(LINE_BREAK_TAG_RE, " ")
			.replaceAll(INLINE_TAG_RE, "");
	}
	return text
		.replaceAll(/[\r\n\t\u00a0]+/g, " ")
		.replaceAll(/\s{2,}/g, " ")
		.trim();
}

export function cleanLiteratureAbstract(raw: string): string {
	if (!raw) return "";
	const normalized = stripTagsPreservingBlocks(raw)
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n")
		.replaceAll("\u00a0", " ");
	const rawBlocks = normalized
		.split(/\n{2,}/)
		.map((block) => collapseBrokenLinesInBlock(block))
		.filter(Boolean);
	if (!rawBlocks.length) return "";
	const folded = foldIsolatedParagraphs(rawBlocks);
	return folded
		.map((p) => p.replaceAll(/[ \t]+/g, " ").trim())
		.filter(Boolean)
		.join("\n\n");
}

function cleanSuggestedMetadata(
	meta: LiteratureSuggestedMetadata | undefined,
): LiteratureSuggestedMetadata | undefined {
	if (!meta) return undefined;
	return {
		...meta,
		...(meta.title !== undefined ? { title: cleanLiteratureTitle(meta.title) } : {}),
		...(meta.abstractEn !== undefined ? { abstractEn: cleanLiteratureAbstract(meta.abstractEn) } : {}),
		...(meta.abstractZh !== undefined ? { abstractZh: cleanLiteratureAbstract(meta.abstractZh) } : {}),
	};
}

export function cleanLiteratureRecord(record: LiteratureRecord): LiteratureRecord {
	const title = cleanLiteratureTitle(record.title);
	const abstractEn = cleanLiteratureAbstract(record.abstractEn);
	const abstractZh = cleanLiteratureAbstract(record.abstractZh);
	const suggestedMetadata = cleanSuggestedMetadata(record.suggestedMetadata);
	if (
		title === record.title &&
		abstractEn === record.abstractEn &&
		abstractZh === record.abstractZh &&
		suggestedMetadata === record.suggestedMetadata
	) {
		return record;
	}
	return {
		...record,
		title,
		abstractEn,
		abstractZh,
		...(suggestedMetadata ? { suggestedMetadata } : {}),
	};
}
