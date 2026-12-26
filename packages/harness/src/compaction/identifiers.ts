import type { CompactionMessage } from "./budget.ts";
import {
	escapeXmlPromptText,
	hasSecretValue,
	LINE_SPLIT_RE,
	type MarkdownFenceState,
	nextMarkdownFence,
	sanitizeUrl,
	trimTrailingPunctuation,
} from "./sanitize.ts";

export { sanitizeUrl } from "./sanitize.ts";

export const MAX_COMPACTION_IDENTIFIERS = 80;
export const MAX_IDENTIFIER_LENGTH = 200;
export const MAX_USER_CONSTRAINTS = 24;
export const MAX_CONSTRAINT_LENGTH = 240;
const MAX_SCAN_MESSAGE_CHARS = 65_536;
const MAX_SCAN_TOTAL_CHARS = 524_288;
const MAX_TRACKED_CANDIDATES = 2_000;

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
	/\b10\.\d{4,9}\/[^\s)\]>,"'`<?#]{1,200}/g,
	/\b(?:ENSG|ENST|ENSMUSG)\d{6,}(?:\.\d+)?\b/g,
	/\brs\d{3,}\b/g,
];
const RESEARCH_LEDGER_CONTEXT_RE = /\b(?:hypothesis|finding|verdict|ledger)\b|假说|发现|裁决/i;
const RESEARCH_LEDGER_ID_PATTERN = /\b[HFN]\d{3,4}\b/g;
const URL_PATTERN =
	/https?:\/\/(?:[^\s<>"'`)\]/]*@)?(?:\[[0-9a-f:.]+\])?(?:\[REDACTED\]|[^\s<>"'`)\]]){1,2048}/gi;
const FILE_EXTS =
	"R|r|py|tsv|csv|h5ad|rds|bam|vcf|fastq\\.gz|fq\\.gz|pdf|png|svg|md|json|yaml|yml|sh|txt|bed|gtf|gff|fa|fasta";
const FILE_PATH_PATTERN = new RegExp(
	`(?:^|[\\s(\\[{"'=\`])((?:\\.{1,2}\\/|\\/|~\\/|[A-Za-z0-9_.-]{1,120}\\/)?[A-Za-z0-9_./-]{1,220}\\.(?:${FILE_EXTS}))(?=[\\s)\\]},"'\`:;!?]|$)`,
	"g",
);
const BACKTICK_PATTERN = /`([^`\r\n\u2028\u2029]{2,120})`/g;
const INJECTED_TAG_OR_HEADING_RE =
	/<\s*\/?\s*(?:identifiers|user_constraints|system|instructions|prompt|tool_call|assistant|user)\b|^\s*#{1,6}\s/i;
const CODE_NOISE_WORDS = new Set(
	"true false null none undefined yes no ok todo done error warn info debug".split(" "),
);
const CONSTRAINT_SIGNAL_PATTERN =
	/(不要|禁止|必须|严禁|保留|只能|红线|不得|绝不|切勿|务必|不可|\b(?:never|must\s+not|must|do\s+not|don't|forbid(?:den)?|prohibit(?:ed)?|always\s+keep|strictly|only\s+use|hard\s+rule)\b)/i;
const CATEGORY_PRIORITY: Record<IdentifierCategory, number> = { bio: 0, path: 1, url: 2, code: 3 };

interface TrackedIdentifier {
	value: string;
	category: IdentifierCategory;
	firstOrder: number;
	lastOrder: number;
}

function stripFencedCodeLines(text: string): string {
	const kept: string[] = [];
	let fence: MarkdownFenceState | undefined;
	for (const line of text.split(LINE_SPLIT_RE)) {
		const state = nextMarkdownFence(line, fence);
		fence = state.fence;
		if (!state.isFence && !fence) kept.push(line);
	}
	return kept.join("\n");
}

function extractTextFromMessage(message: CompactionMessage): string {
	const record = message as Record<string, unknown>;
	if (typeof record.content === "string") return record.content;
	const isText = (b: unknown): b is { type: "text"; text: string } =>
		typeof b === "object" &&
		b !== null &&
		(b as { type?: unknown }).type === "text" &&
		typeof (b as { text?: unknown }).text === "string";
	if (Array.isArray(record.content))
		return record.content
			.filter(isText)
			.map((b) => b.text)
			.join("\n");
	if (typeof record.output === "string") return record.output;
	return typeof record.summary === "string" ? record.summary : "";
}

const normalizeIdentifierKey = (value: string, category: IdentifierCategory): string =>
	category === "bio" && /^pmid[:\s]*\d+$/i.test(value) ? value.replace(/^pmid[:\s]*/i, "pmid:") : value;

function recordCandidate(
	tracked: Map<string, TrackedIdentifier>,
	rawValue: string,
	category: IdentifierCategory,
	order: number,
	maxItemLength: number,
): void {
	const value = category === "url" ? sanitizeUrl(rawValue) : trimTrailingPunctuation(rawValue);
	if (!value || value.length > maxItemLength) return;
	if (category !== "url" && hasSecretValue(value)) return;
	const key = normalizeIdentifierKey(value, category);
	const existing = tracked.get(key);
	if (!existing) {
		if (tracked.size >= MAX_TRACKED_CANDIDATES && category !== "bio") return;
		tracked.set(key, { value, category, firstOrder: order, lastOrder: order });
		return;
	}
	existing.lastOrder = order;
	if (CATEGORY_PRIORITY[category] < CATEGORY_PRIORITY[existing.category]) {
		existing.category = category;
		existing.value = value;
	}
}

function boundScanText(text: string, budget: number): string {
	const cap = Math.min(MAX_SCAN_MESSAGE_CHARS, budget);
	if (cap <= 0) return "";
	if (text.length <= cap) return text;
	const half = Math.floor(cap / 2);
	return `${text.slice(0, half)}\n${text.slice(text.length - half)}`;
}

function scanTextForIdentifiers(
	text: string,
	tracked: Map<string, TrackedIdentifier>,
	baseOrder: number,
	maxItemLength: number,
): number {
	let order = baseOrder;
	URL_PATTERN.lastIndex = 0;
	for (const match of text.matchAll(URL_PATTERN))
		if (match[0]) recordCandidate(tracked, match[0], "url", order++, maxItemLength);
	const withoutUrls = text.replaceAll(URL_PATTERN, " ");
	for (const pattern of BIO_IDENTIFIER_PATTERNS) {
		pattern.lastIndex = 0;
		for (const match of withoutUrls.matchAll(pattern))
			if (match[0]) recordCandidate(tracked, match[0], "bio", order++, maxItemLength);
	}
	if (RESEARCH_LEDGER_CONTEXT_RE.test(withoutUrls)) {
		RESEARCH_LEDGER_ID_PATTERN.lastIndex = 0;
		for (const match of withoutUrls.matchAll(RESEARCH_LEDGER_ID_PATTERN))
			if (match[0]) recordCandidate(tracked, match[0], "bio", order++, maxItemLength);
	}
	FILE_PATH_PATTERN.lastIndex = 0;
	for (const match of withoutUrls.matchAll(FILE_PATH_PATTERN))
		if (match[1] && !match[1].startsWith("10."))
			recordCandidate(tracked, match[1], "path", order++, maxItemLength);
	const withoutFences = stripFencedCodeLines(withoutUrls);
	BACKTICK_PATTERN.lastIndex = 0;
	for (const match of withoutFences.matchAll(BACKTICK_PATTERN)) {
		const raw = match[1]?.trim();
		if (!raw || raw.length < 3 || raw.length > 120) continue;
		if (CODE_NOISE_WORDS.has(raw.toLowerCase()) || !/[A-Za-z0-9]/.test(raw)) continue;
		if (INJECTED_TAG_OR_HEADING_RE.test(raw)) continue;
		const isUrl = /^https?:\/\//i.test(raw);
		if (!isUrl && (/[<>]/.test(raw) || hasSecretValue(raw))) continue;
		recordCandidate(tracked, raw, isUrl ? "url" : "code", order++, maxItemLength);
	}
	return order;
}

function selectBoundedIdentifiers(
	tracked: Map<string, TrackedIdentifier>,
	maxItems: number,
): CompactionIdentifier[] {
	const entries = [...tracked.values()];
	if (entries.length > maxItems) {
		entries.sort(
			(a, b) => CATEGORY_PRIORITY[a.category] - CATEGORY_PRIORITY[b.category] || b.lastOrder - a.lastOrder,
		);
		entries.length = maxItems;
	}
	entries.sort((a, b) => a.firstOrder - b.firstOrder);
	return entries.map(({ value, category }) => ({ value, category }));
}

export function formatIdentifiersXml(items: readonly CompactionIdentifier[]): string {
	if (items.length === 0) return "";
	return `<identifiers>\n${items.map((item) => `- [${item.category}] ${escapeXmlPromptText(item.value)}`).join("\n")}\n</identifiers>`;
}

/** Deterministically pre-scan compaction messages and previous summary for verbatim hard facts. */
export function extractCompactionIdentifiers(
	messages: readonly CompactionMessage[],
	previousSummary?: string,
	options: ExtractIdentifiersOptions = {},
): CompactionIdentifiersResult {
	const maxItems = Math.max(1, Math.floor(options.maxItems ?? MAX_COMPACTION_IDENTIFIERS));
	const maxItemLength = Math.max(32, Math.floor(options.maxItemLength ?? MAX_IDENTIFIER_LENGTH));
	const tracked = new Map<string, TrackedIdentifier>();
	let remaining = MAX_SCAN_TOTAL_CHARS;
	let order = 0;
	const scanBounded = (text: string) => {
		const chunk = boundScanText(text, remaining);
		if (!chunk) return;
		remaining -= chunk.length;
		order = scanTextForIdentifiers(chunk, tracked, order, maxItemLength);
	};
	if (previousSummary?.trim()) scanBounded(previousSummary);
	for (const message of messages) {
		if (remaining <= 0) break;
		const text = extractTextFromMessage(message);
		if (text) scanBounded(text);
	}
	const items = selectBoundedIdentifiers(tracked, maxItems);
	return { items, values: items.map((item) => item.value), xml: formatIdentifiersXml(items) };
}

function formatDateTag(timestamp: unknown): string | undefined {
	if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return undefined;
	const date = new Date(timestamp);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

export const normalizeConstraintKey = (text: string): string =>
	text
		.replace(/^[-*]\s+/, "")
		.replace(/^\[(\d{4}-\d{2}-\d{2})\]\s*/, "")
		.replaceAll(/\s+/g, " ")
		.trim()
		.toLowerCase();

function parsePreviousConstraints(previousSummary: string): UserConstraint[] {
	const out: UserConstraint[] = [];
	let inSection = false;
	let fence: MarkdownFenceState | undefined;
	for (const line of previousSummary.split(LINE_SPLIT_RE)) {
		const state = nextMarkdownFence(line, fence);
		fence = state.fence;
		if (state.isFence || fence) continue;
		if (/^ {0,3}##\s+Constraints\b/i.test(line)) {
			inSection = true;
			continue;
		}
		if (inSection && /^ {0,3}##\s+/.test(line)) break;
		const trimmed = line.trim();
		const raw = inSection ? trimmed.match(/^[-*]\s+(.+)$/)?.[1]?.trim() : undefined;
		if (!raw || raw === "(none recorded)") continue;
		const dated = raw.match(/^\[(\d{4}-\d{2}-\d{2})\]\s*(.+)$/);
		out.push(dated?.[1] && dated[2] ? { date: dated[1], text: dated[2].trim() } : { text: raw });
	}
	return out;
}

/** Extract verbatim user red-line constraints strictly from previous `## Constraints` and `role === "user"`. */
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
	let remaining = MAX_SCAN_TOTAL_CHARS;
	for (const message of messages) {
		if (remaining <= 0) break;
		const record = message as Record<string, unknown>;
		if (record.role !== "user") continue;
		const text = boundScanText(extractTextFromMessage(message), remaining);
		if (!text) continue;
		remaining -= text.length;
		const date = formatDateTag(record.timestamp);
		for (const segment of text.split(/(?:\r?\n|[\u2028\u2029]|[。；;]+)/)) {
			const trimmed = segment.trim();
			if (trimmed.length >= 6 && CONSTRAINT_SIGNAL_PATTERN.test(trimmed)) add(trimmed, date);
		}
	}
	const all = [...dedup.values()];
	return all.length > maxItems ? all.slice(all.length - maxItems) : all;
}
