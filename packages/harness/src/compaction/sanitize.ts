import { REDACTED, redactSecrets } from "@gyoungwe/drone-contracts";

export const LINE_BREAK_RE = /[\r\n\u2028\u2029]+/g;
export const LINE_SPLIT_RE = /\r?\n|\u2028|\u2029/;

export interface MarkdownFenceState {
	readonly ch: "`" | "~";
	readonly len: number;
}

/** CommonMark §4.5 fenced code state machine supporting arbitrary length `>= 3` fences and inline backtick lines. */
export function nextMarkdownFence(
	line: string,
	fence: MarkdownFenceState | undefined,
): { readonly fence: MarkdownFenceState | undefined; readonly isFence: boolean } {
	const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
	if (!match?.[1]) return { fence, isFence: false };
	const run = match[1];
	const ch = run[0] as "`" | "~";
	const rest = match[2] ?? "";
	if (!fence) {
		if (ch === "`" && rest.includes("`")) return { fence: undefined, isFence: false };
		return { fence: { ch, len: run.length }, isFence: true };
	}
	if (ch === fence.ch && run.length >= fence.len && /^\s*$/.test(rest)) {
		return { fence: undefined, isFence: true };
	}
	return { fence, isFence: false };
}

/** Escapes XML prompt boundaries and collapses ASCII + Unicode line separators (`U+2028`/`U+2029`). */
export function escapeXmlPromptText(value: string): string {
	return value.replaceAll(LINE_BREAK_RE, " ").replaceAll("<", "&lt;").replaceAll(">", "&gt;").trim();
}

const SENSITIVE_KEY_LOWER_RE =
	/(?:^|[_-])(?:api[_-]?key|access[_-]?(?:token|key)|refresh[_-]?token|auth(?:orization|[_-]?token|[_-]?header)?|id[_-]?token|bearer(?:[_-]?(?:token|auth))?|token|secret|password|passwd|pwd|key|sig|signature|credential|credentials|session(?:[_-]?(?:id|token))?|cookie|jwt)(?:[_-]?\d+)?$/i;
const SENSITIVE_KEY_CAMEL_RE =
	/(?:Token|Key|Secret|Password|Passwd|Signature|Credential|Credentials|Authorization|Auth|Session|SessionId|Bearer|Cookie|Jwt)(?:\d+)?$/;
const SENSITIVE_COMPACT_RE =
	/^(?:.*(?:apikey|accesstoken|bearertoken|authtoken|refreshtoken|idtoken|clientsecret|privatekey|secretkey|accesskey|signingkey|sessionid|sessiontoken|bearerauth|authorization|authheader|credential|credentials|password|passwd|secret|signature|cookie|jwt|oauth|xapikey|xauthtoken)|token|auth|bearer|pwd|sig|key|session)$/;
const SENSITIVE_PAIR_FALLBACK_RE =
	/([?&#](?:[^=&#\s]{0,40}(?:api[_-]?key|token|secret|password|passwd|pwd|auth|key|sig|signature|credential|session|cookie|jwt)[^=&#\s]{0,12})=)[^&#\s]+/gi;

export function trimTrailingPunctuation(raw: string): string {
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

export function isSensitiveParamKey(key: string): boolean {
	const tail = key.slice(Math.max(key.lastIndexOf("?"), key.lastIndexOf("/")) + 1);
	if (SENSITIVE_KEY_LOWER_RE.test(tail) || SENSITIVE_KEY_CAMEL_RE.test(tail)) return true;
	const compact = tail
		.toLowerCase()
		.replaceAll(/[^a-z0-9]/gu, "")
		.replace(/\d+$/u, "");
	return compact.length > 0 && SENSITIVE_COMPACT_RE.test(compact);
}

export const hasSecretValue = (value: string): boolean =>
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
	const qIdx = raw.indexOf("?");
	if (qIdx >= 0) {
		const routePrefix = raw.slice(0, qIdx);
		const queryPart = raw.slice(qIdx + 1);
		const q = queryPart.includes("=") ? sanitizeParamList(queryPart) : { text: queryPart, changed: false };
		const routeRedacted = hasSecretValue(routePrefix)
			? redactSecrets(routePrefix, undefined, REDACTED, { highEntropy: false })
			: routePrefix;
		const changed = q.changed || routeRedacted !== routePrefix;
		return { text: changed ? `#${routeRedacted}?${q.text}` : hash, changed };
	}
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
