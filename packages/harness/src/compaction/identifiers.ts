import { REDACTED, redactSecrets } from "@gyoungwe/drone-contracts";
import type { CompactionMessage } from "./budget.ts";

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
	/\b10\.\d{4,9}\/[^\s)\]>,"'`<]{1,200}/g,
	/\b(?:ENSG|ENST|ENSMUSG)\d{6,}(?:\.\d+)?\b/g,
	/\brs\d{3,}\b/g,
];
const URL_PATTERN = /https?:\/\/(?:\[REDACTED\]|[^\s<>"'`)\]]){1,2048}/g;
const FILE_EXTS =
	"R|r|py|tsv|csv|h5ad|rds|bam|vcf|fastq\\.gz|fq\\.gz|pdf|png|svg|md|json|yaml|yml|sh|txt|bed|gtf|gff|fa|fasta";
const FILE_PATH_PATTERN = new RegExp(
	`(?:^|[\\s(\\[{"'=\`])((?:\\.{1,2}\\/|\\/|~\\/|[A-Za-z0-9_.-]{1,120}\\/)?[A-Za-z0-9_./-]{1,220}\\.(?:${FILE_EXTS}))(?=[\\s)\\]},"'\`:;!?]|$)`,
	"g",
);
const BACKTICK_PATTERN = /`([^`\r\n]{2,120})`/g;
const FENCED_CODE_BLOCK_PATTERN = /```[\s\S]*?```/g;
const INJECTED_TAG_OR_HEADING_RE =
	/<\/?(?:identifiers|user_constraints|system|instructions|prompt|tool_call|assistant|user)\b|^\s*#{1,6}\s/i;
const SENSITIVE_KEY_LOWER_RE =
	/(?:^|[_-])(?:api[_-]?key|access[_-]?(?:token|key)|refresh[_-]?token|auth(?:orization|[_-]?token|[_-]?header)?|id[_-]?token|bearer|token|secret|password|passwd|pwd|key|sig|signature|credential|credentials|session|cookie|jwt)(?:[_-]?\d+)?$/i;
const SENSITIVE_KEY_CAMEL_RE =
	/(?:Token|Key|Secret|Password|Passwd|Signature|Credential|Credentials|Authorization|Cookie|Jwt)(?:\d+)?$/;
const SENSITIVE_PAIR_FALLBACK_RE =
	/([?&#](?:[^=&#\s]{0,40}(?:api[_-]?key|token|secret|password|passwd|pwd|auth|key|sig|signature|credential|cookie|jwt)[^=&#\s]{0,12})=)[^&#\s]+/gi;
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

function trimTrailingPunctuation(raw: string): string {
	let value = raw.trim();
	while (value.length > 0) {
		const last = value.at(-1);
		if (!last) break;
		const head = value.slice(0, -1);
		const unbalanced = (last === ")" && !head.includes("(")) || (last === "]" && !head.includes("["));
		if (!".,;:!?\"'`>".includes(last) && !unbalanced) break;
		value = head;
	}
	return value;
}

const isSensitiveParamKey = (key: string): boolean =>
	SENSITIVE_KEY_LOWER_RE.test(key) || SENSITIVE_KEY_CAMEL_RE.test(key);
const hasSecretValue = (value: string): boolean =>
	redactSecrets(value, undefined, REDACTED, { highEntropy: false }) !== value;

function sanitizeParamList(raw: string): { text: string; changed: boolean } {
	const pairs: string[] = [];
	let changed = false;
	for (const [k, v] of new URLSearchParams(raw).entries()) {
		const sensitive = isSensitiveParamKey(k) || hasSecretValue(v);
		if (sensitive) changed = true;
		pairs.push(`${encodeURIComponent(k)}=${sensitive ? REDACTED : encodeURIComponent(v)}`);
	}
	return { text: pairs.join("&"), changed };
}

function sanitizeHashPart(hash: string): { text: string; changed: boolean } {
	if (hash.length <= 1) return { text: hash, changed: false };
	const raw = hash.slice(1);
	if (raw.includes("=")) {
		const h = sanitizeParamList(raw);
		return { text: h.changed ? `#${h.text}` : hash, changed: h.changed };
	}
	if (!hasSecretValue(raw)) return { text: hash, changed: false };
	return { text: `#${redactSecrets(raw, undefined, REDACTED, { highEntropy: false })}`, changed: true };
}

/** Sanitize a URL by stripping userinfo/trailing punctuation and redacting sensitive query/hash tokens. */
export function sanitizeUrl(rawUrl: string): string {
	const cleaned = trimTrailingPunctuation(rawUrl);
	if (!cleaned) return "";
	try {
		const parsed = new URL(cleaned);
		const q = parsed.search ? sanitizeParamList(parsed.search.slice(1)) : { text: "", changed: false };
		const h = sanitizeHashPart(parsed.hash || "");
		const changed = Boolean(parsed.username || parsed.password) || q.changed || h.changed;
		if (!changed) return cleaned;
		const queryPart = parsed.search ? (q.changed ? `?${q.text}` : parsed.search) : "";
		return `${parsed.origin}${parsed.pathname}${queryPart}${h.text}`;
	} catch {
		const stripped = cleaned
			.replace(/^(https?:\/\/)[^/\s@]+@/i, "$1")
			.replaceAll(SENSITIVE_PAIR_FALLBACK_RE, `$1${REDACTED}`);
		return redactSecrets(stripped, undefined, REDACTED, { highEntropy: false });
	}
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
	for (const pattern of BIO_IDENTIFIER_PATTERNS) {
		pattern.lastIndex = 0;
		for (const match of text.matchAll(pattern))
			if (match[0]) recordCandidate(tracked, match[0], "bio", order++, maxItemLength);
	}
	URL_PATTERN.lastIndex = 0;
	for (const match of text.matchAll(URL_PATTERN))
		if (match[0]) recordCandidate(tracked, match[0], "url", order++, maxItemLength);
	const withoutUrls = text.replaceAll(URL_PATTERN, " ");
	FILE_PATH_PATTERN.lastIndex = 0;
	for (const match of withoutUrls.matchAll(FILE_PATH_PATTERN))
		if (match[1] && !match[1].startsWith("10."))
			recordCandidate(tracked, match[1], "path", order++, maxItemLength);
	const withoutFences = withoutUrls.replaceAll(FENCED_CODE_BLOCK_PATTERN, " ");
	BACKTICK_PATTERN.lastIndex = 0;
	for (const match of withoutFences.matchAll(BACKTICK_PATTERN)) {
		const raw = match[1]?.trim();
		if (!raw || raw.length < 3 || raw.length > 120) continue;
		if (CODE_NOISE_WORDS.has(raw.toLowerCase()) || !/[A-Za-z0-9]/.test(raw)) continue;
		if (INJECTED_TAG_OR_HEADING_RE.test(raw)) continue;
		const isUrl = /^https?:\/\//i.test(raw);
		if (!isUrl && hasSecretValue(raw)) continue;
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
	const safe = (v: string) =>
		v.replaceAll(/[\r\n]+/g, " ").replaceAll(/<\/(identifiers|user_constraints)/gi, "&lt;/$1");
	return `<identifiers>\n${items.map((item) => `- [${item.category}] ${safe(item.value)}`).join("\n")}\n</identifiers>`;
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
	let fence: string | undefined;
	for (const line of previousSummary.split(/\r?\n/)) {
		const trimmed = line.trim();
		const fm = trimmed.match(/^(`{3,}|~{3,})/);
		if (fm?.[1]) {
			fence = !fence ? fm[1][0] : fm[1][0] === fence ? undefined : fence;
			continue;
		}
		if (fence) continue;
		if (/^##\s+Constraints\b/i.test(trimmed)) {
			inSection = true;
			continue;
		}
		if (inSection && /^##\s+/.test(trimmed)) break;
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
		for (const segment of text.split(/(?:\r?\n|[。；;]+)/)) {
			const trimmed = segment.trim();
			if (trimmed.length >= 6 && CONSTRAINT_SIGNAL_PATTERN.test(trimmed)) add(trimmed, date);
		}
	}
	const all = [...dedup.values()];
	return all.length > maxItems ? all.slice(all.length - maxItems) : all;
}
