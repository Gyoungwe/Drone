import type { CompactionMessage } from "./budget.ts";

export const MAX_COMPACTION_IDENTIFIERS = 80;
export const MAX_IDENTIFIER_LENGTH = 200;
export const MAX_USER_CONSTRAINTS = 24;
export const MAX_CONSTRAINT_LENGTH = 240;

export type IdentifierCategory = "bio" | "path" | "url" | "code";

export interface CompactionIdentifier {
	value: string;
	category: IdentifierCategory;
}

export interface CompactionIdentifiersResult {
	items: CompactionIdentifier[];
	values: string[];
	xml: string;
}

export interface UserConstraint {
	text: string;
	date?: string;
}

export interface ExtractIdentifiersOptions {
	maxItems?: number;
	maxItemLength?: number;
}

export interface ExtractConstraintsOptions {
	maxItems?: number;
	maxItemLength?: number;
}

const BIO_IDENTIFIER_PATTERNS: readonly RegExp[] = [
	/\b(?:GSE|GSM|SRR|SRX|SRP|PRJNA|PRJEB|PRJDB|PMC)\d+\b/g,
	/\bPMID[:\s]*\d+\b/gi,
	/\b10\.\d{4,9}\/[^\s)\]>,"'`]+/g,
	/\b(?:ENSG|ENST|ENSMUSG)\d{6,}(?:\.\d+)?\b/g,
	/\brs\d{3,}\b/g,
];

const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/g;
const FILE_EXTS =
	"R|r|py|tsv|csv|h5ad|rds|bam|vcf|fastq\\.gz|fq\\.gz|pdf|png|svg|md|json|yaml|yml|sh|txt|bed|gtf|gff|fa|fasta";
const FILE_PATH_PATTERN = new RegExp(
	`(?:^|[\\s(\\[{"'=\`])((?:\\.{1,2}\\/|\\/|~\\/|[A-Za-z0-9_.-]+\\/)?[A-Za-z0-9_./-]+\\.(?:${FILE_EXTS}))(?=[\\s)\\]},"'\`:;!?]|$)`,
	"g",
);
const BACKTICK_PATTERN = /`([^`\n]{2,120})`/g;
const FENCED_CODE_BLOCK_PATTERN = /```[\s\S]*?```/g;

const SENSITIVE_QUERY_KEY_PATTERN =
	/(?:^|[_-])(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|token|secret|password|passwd|pwd|auth|key|sig|signature|session|cookie|jwt|bearer)$/i;
const SENSITIVE_QUERY_FALLBACK_PATTERN =
	/([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|key|sig|signature|auth)=)[^&#\s]+/gi;

const CODE_NOISE_WORDS = new Set([
	"true",
	"false",
	"null",
	"none",
	"undefined",
	"yes",
	"no",
	"ok",
	"todo",
	"done",
	"error",
	"warn",
	"info",
	"debug",
]);

const CONSTRAINT_SIGNAL_PATTERN =
	/(不要|禁止|必须|严禁|保留|只能|红线|不得|绝不|切勿|务必|不可|\b(?:never|must\s+not|must|do\s+not|don't|forbid(?:den)?|prohibit(?:ed)?|always\s+keep|strictly|only\s+use|hard\s+rule)\b)/i;

const CATEGORY_PRIORITY: Record<IdentifierCategory, number> = { bio: 0, path: 1, url: 2, code: 3 };

interface TrackedIdentifier {
	value: string;
	category: IdentifierCategory;
	firstOrder: number;
	lastOrder: number;
}

function trimTrailingPunctuation(raw: string): string {
	let value = raw.trim();
	while (value.length > 0) {
		const last = value.at(-1);
		if (!last) break;
		if (".,;:!?\"'`]>".includes(last) || (last === ")" && !value.slice(0, -1).includes("("))) {
			value = value.slice(0, -1);
			continue;
		}
		break;
	}
	return value;
}

/** Sanitize a URL by stripping trailing punctuation and redacting sensitive query tokens/keys. */
export function sanitizeUrl(rawUrl: string): string {
	const cleaned = trimTrailingPunctuation(rawUrl);
	if (!cleaned) return "";
	try {
		const parsed = new URL(cleaned);
		if (!parsed.search) return cleaned;
		const pairs: string[] = [];
		let changed = false;
		for (const [k, v] of parsed.searchParams.entries()) {
			if (SENSITIVE_QUERY_KEY_PATTERN.test(k)) {
				pairs.push(`${encodeURIComponent(k)}=[REDACTED]`);
				changed = true;
			} else {
				pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
			}
		}
		if (!changed) return cleaned;
		return `${parsed.origin}${parsed.pathname}?${pairs.join("&")}${parsed.hash || ""}`;
	} catch {
		return cleaned.replaceAll(SENSITIVE_QUERY_FALLBACK_PATTERN, "$1[REDACTED]");
	}
}

function extractTextFromMessage(message: CompactionMessage): string {
	const record = message as Record<string, unknown>;
	if (typeof record.content === "string") return record.content;
	if (Array.isArray(record.content)) {
		const parts: string[] = [];
		for (const block of record.content) {
			if (
				typeof block === "object" &&
				block !== null &&
				(block as { type?: unknown }).type === "text" &&
				typeof (block as { text?: unknown }).text === "string"
			) {
				parts.push((block as { text: string }).text);
			}
		}
		return parts.join("\n");
	}
	if (typeof record.output === "string") return record.output;
	if (typeof record.summary === "string") return record.summary;
	return "";
}

function normalizeIdentifierKey(value: string, category: IdentifierCategory): string {
	return category === "bio" && /^pmid[:\s]*\d+$/i.test(value)
		? value.replace(/^pmid[:\s]*/i, "pmid:")
		: value;
}

function recordCandidate(
	tracked: Map<string, TrackedIdentifier>,
	rawValue: string,
	category: IdentifierCategory,
	order: number,
	maxItemLength: number,
): void {
	const value = category === "url" ? sanitizeUrl(rawValue) : trimTrailingPunctuation(rawValue);
	if (!value || value.length > maxItemLength) return;
	const key = normalizeIdentifierKey(value, category);
	const existing = tracked.get(key);
	if (!existing) {
		tracked.set(key, { value, category, firstOrder: order, lastOrder: order });
		return;
	}
	existing.lastOrder = order;
	if (CATEGORY_PRIORITY[category] < CATEGORY_PRIORITY[existing.category]) {
		existing.category = category;
		existing.value = value;
	}
}

function scanTextForIdentifiers(
	text: string,
	tracked: Map<string, TrackedIdentifier>,
	baseOrder: number,
	maxItemLength: number,
): number {
	let order = baseOrder;
	for (const pattern of BIO_IDENTIFIER_PATTERNS) {
		pattern.lastIndex = 0;
		for (const match of text.matchAll(pattern)) {
			if (match[0]) recordCandidate(tracked, match[0], "bio", order++, maxItemLength);
		}
	}
	URL_PATTERN.lastIndex = 0;
	for (const match of text.matchAll(URL_PATTERN)) {
		if (match[0]) recordCandidate(tracked, match[0], "url", order++, maxItemLength);
	}
	const withoutUrls = text.replaceAll(URL_PATTERN, " ");
	FILE_PATH_PATTERN.lastIndex = 0;
	for (const match of withoutUrls.matchAll(FILE_PATH_PATTERN)) {
		if (match[1] && !match[1].startsWith("10.")) {
			recordCandidate(tracked, match[1], "path", order++, maxItemLength);
		}
	}
	const withoutFences = withoutUrls.replaceAll(FENCED_CODE_BLOCK_PATTERN, " ");
	BACKTICK_PATTERN.lastIndex = 0;
	for (const match of withoutFences.matchAll(BACKTICK_PATTERN)) {
		const raw = match[1]?.trim();
		if (!raw || raw.length < 3 || raw.length > 120) continue;
		if (CODE_NOISE_WORDS.has(raw.toLowerCase()) || !/[A-Za-z0-9]/.test(raw)) continue;
		recordCandidate(tracked, raw, /^https?:\/\//i.test(raw) ? "url" : "code", order++, maxItemLength);
	}
	return order;
}

function selectBoundedIdentifiers(
	tracked: Map<string, TrackedIdentifier>,
	maxItems: number,
): CompactionIdentifier[] {
	const entries = [...tracked.values()];
	if (entries.length <= maxItems) {
		entries.sort((a, b) => a.firstOrder - b.firstOrder);
		return entries.map(({ value, category }) => ({ value, category }));
	}
	entries.sort(
		(a, b) => CATEGORY_PRIORITY[a.category] - CATEGORY_PRIORITY[b.category] || b.lastOrder - a.lastOrder,
	);
	const kept = entries.slice(0, maxItems);
	kept.sort((a, b) => a.firstOrder - b.firstOrder);
	return kept.map(({ value, category }) => ({ value, category }));
}

export function formatIdentifiersXml(items: readonly CompactionIdentifier[]): string {
	if (items.length === 0) return "";
	return `<identifiers>\n${items.map((item) => `- [${item.category}] ${item.value}`).join("\n")}\n</identifiers>`;
}

/**
 * Deterministically pre-scan compaction messages and any previous summary for
 * verbatim bioinformatics accessions, DOIs/PMIDs, file paths, sanitized URLs,
 * and inline code handles with zero LLM cost.
 */
export function extractCompactionIdentifiers(
	messages: readonly CompactionMessage[],
	previousSummary?: string,
	options: ExtractIdentifiersOptions = {},
): CompactionIdentifiersResult {
	const maxItems = Math.max(1, Math.floor(options.maxItems ?? MAX_COMPACTION_IDENTIFIERS));
	const maxItemLength = Math.max(32, Math.floor(options.maxItemLength ?? MAX_IDENTIFIER_LENGTH));
	const tracked = new Map<string, TrackedIdentifier>();
	let order = previousSummary?.trim()
		? scanTextForIdentifiers(previousSummary, tracked, 0, maxItemLength)
		: 0;
	for (const message of messages) {
		const text = extractTextFromMessage(message);
		if (text) order = scanTextForIdentifiers(text, tracked, order, maxItemLength);
	}
	const items = selectBoundedIdentifiers(tracked, maxItems);
	return { items, values: items.map((item) => item.value), xml: formatIdentifiersXml(items) };
}

function formatDateTag(timestamp: unknown): string | undefined {
	if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return undefined;
	const date = new Date(timestamp);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

export function normalizeConstraintKey(text: string): string {
	return text
		.replace(/^[-*]\s+/, "")
		.replace(/^\[(\d{4}-\d{2}-\d{2})\]\s*/, "")
		.replaceAll(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

function parsePreviousConstraints(previousSummary: string): UserConstraint[] {
	const out: UserConstraint[] = [];
	let inSection = false;
	for (const line of previousSummary.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (/^##\s+Constraints\b/i.test(trimmed)) {
			inSection = true;
			continue;
		}
		if (inSection && /^##\s+/.test(trimmed)) break;
		if (!inSection) continue;
		const bullet = trimmed.match(/^[-*]\s+(.+)$/);
		const raw = bullet?.[1]?.trim();
		if (!raw || raw === "(none recorded)") continue;
		const dated = raw.match(/^\[(\d{4}-\d{2}-\d{2})\]\s*(.+)$/);
		out.push(dated?.[1] && dated[2] ? { date: dated[1], text: dated[2].trim() } : { text: raw });
	}
	return out;
}

/**
 * Extract verbatim user red-line constraints from previous summary `## Constraints`
 * and user messages containing strong constraint directives.
 */
export function extractUserConstraints(
	messages: readonly CompactionMessage[],
	previousSummary?: string,
	options: ExtractConstraintsOptions = {},
): UserConstraint[] {
	const maxItems = Math.max(1, Math.floor(options.maxItems ?? MAX_USER_CONSTRAINTS));
	const maxLen = Math.max(32, Math.floor(options.maxItemLength ?? MAX_CONSTRAINT_LENGTH));
	const dedup = new Map<string, UserConstraint>();

	const add = (text: string, date?: string) => {
		const cleaned = text
			.replace(/^[-*]\s+/, "")
			.replaceAll(/\s+/g, " ")
			.trim();
		if (cleaned.length < 6) return;
		const bounded = cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
		const key = normalizeConstraintKey(bounded);
		if (!key) return;
		const existing = dedup.get(key);
		if (!existing) dedup.set(key, date ? { text: bounded, date } : { text: bounded });
		else if (!existing.date && date) dedup.set(key, { text: existing.text, date });
	};

	if (previousSummary?.trim()) {
		for (const item of parsePreviousConstraints(previousSummary)) add(item.text, item.date);
	}
	for (const message of messages) {
		const record = message as Record<string, unknown>;
		if (record.role !== "user") continue;
		const text = extractTextFromMessage(message);
		if (!text) continue;
		const date = formatDateTag(record.timestamp);
		for (const segment of text.split(/(?:\r?\n|[。；;]+)/)) {
			const trimmed = segment.trim();
			if (trimmed.length >= 6 && CONSTRAINT_SIGNAL_PATTERN.test(trimmed)) add(trimmed, date);
		}
	}
	const all = [...dedup.values()];
	return all.length > maxItems ? all.slice(all.length - maxItems) : all;
}
