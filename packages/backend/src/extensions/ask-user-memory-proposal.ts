import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { AskQuestion, AskRequest, AskResponse } from "@drone/shared";
import { REDACTED, redactSecrets, type SecretKind, type TokenKind } from "@gyoungwe/drone-contracts";
import type { MemoryProposalBasis, MemoryProposalType } from "@gyoungwe/drone-contracts/nsh-protocol";

export {
	type AskUserAutoApplyDeps,
	type AskUserMemoryRouteResult,
	routeAskUserMemoryProposal,
} from "../services/memory-sync-bus";

export const ASK_USER_ANSWERED_TOPIC = "drone:ask-user-answered/v1";

const HOST_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_USER_QUOTE_LEN = 500;
const MAX_TITLE_LEN = 120;

const trustedAskUserAnsweredSnapshots = new WeakMap<object, AskUserAnsweredEvent>();

function deepFreeze<T>(value: T): T {
	if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
	Object.freeze(value);
	for (const entry of Object.values(value as Record<string, unknown>)) {
		deepFreeze(entry);
	}
	return value;
}

export function markAskUserAnsweredEvent(event: AskUserAnsweredEvent): AskUserAnsweredEvent {
	const snapshot = deepFreeze(structuredClone(event));
	trustedAskUserAnsweredSnapshots.set(snapshot, snapshot);
	return snapshot;
}

export function consumeTrustedAskUserAnsweredEvent(
	value: unknown,
	expectedSessionId?: string,
): AskUserAnsweredEvent | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const snapshot = trustedAskUserAnsweredSnapshots.get(value);
	if (!snapshot) return undefined;
	if (expectedSessionId !== undefined && snapshot.sessionId !== expectedSessionId) return undefined;
	trustedAskUserAnsweredSnapshots.delete(value);
	return snapshot;
}

const SENSITIVE_FIELD_RE =
	/(?<![A-Za-z0-9])(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer|private[_-]?key|client[_-]?secret|credential|cookie|session[_-]?token|token)(?![A-Za-z0-9])|密码|口令|密钥|令牌|私钥|凭证/i;

const SECRET_VALUE_KINDS = new Set<SecretKind | TokenKind>([
	"privateKey",
	"knownToken",
	"urlCredential",
	"secretFlag",
]);
const KNOWN_TOKEN_RE =
	/(?<![A-Za-z0-9])(?:(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[abposr]-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{10,}|glpat-[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9]{36}|ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/;
const AUTH_HEADER_VALUE_RE =
	/(?<![A-Za-z0-9])(?:authorization[ \t]*[:=][ \t]*\S+|bearer[ \t]+(?:"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|[^\s,;'"`]+))/i;
const BASIC_AUTH_VALUE_RE =
	/(?<![A-Za-z0-9])[Bb][Aa][Ss][Ii][Cc][ \t]+(?:"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|(?=[A-Za-z0-9+/=_-]*[0-9+/=])[A-Za-z0-9+/=_-]{4,512}|(?=[A-Za-z0-9+/=_-]*[a-z])(?=[A-Za-z0-9+/=_-]*[A-Z])[A-Za-z0-9+/=_-]{12,512})/;
const CREDENTIAL_ASSIGNMENT_RE =
	/(?<![A-Za-z0-9_-])(?:[A-Za-z0-9]{1,24}[_-]){0,4}(?:api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|session[_-]?token|password|passwd|passphrase|secret|token|credential|cookie|authorization)(?:[_-][A-Za-z0-9]{1,24}){0,2}["']?[ \t]*[:=][ \t]*(?:"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|[^\s,;'"`}\]]+)/i;

function containsSecretValue(text: string): boolean {
	if (
		KNOWN_TOKEN_RE.test(text) ||
		AUTH_HEADER_VALUE_RE.test(text) ||
		BASIC_AUTH_VALUE_RE.test(text) ||
		CREDENTIAL_ASSIGNMENT_RE.test(text)
	) {
		return true;
	}
	let found = false;
	redactSecrets(
		text,
		(kind) => {
			if (SECRET_VALUE_KINDS.has(kind)) found = true;
		},
		REDACTED,
		{ highEntropy: false },
	);
	return found;
}

const INVISIBLE_OR_BIDI_RE =
	/[\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u;
const TAG_ESCAPE_RE =
	/<(?:\/\s*)?[a-zA-Z][a-zA-Z0-9_.:-]*(?:[\s/][^>]*)?>|<!--[\s\S]*?drone:durable-memory[\s\S]*?-->/iu;

function hasUnsafeControlOrInvisibleChar(text: string): boolean {
	if (INVISIBLE_OR_BIDI_RE.test(text)) return true;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (
			(code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
			code === 0x7f ||
			(code >= 0x80 && code <= 0x9f)
		) {
			return true;
		}
	}
	return false;
}

const NEGATIVE_EPHEMERAL_VALUES = new Set(["cancel", "skip", "abort", "deny", "取消", "跳过", "拒绝"]);

const EPHEMERAL_CONFIRM_VALUES = new Set([
	"yes",
	"no",
	"ok",
	"okay",
	"cancel",
	"continue",
	"proceed",
	"confirm",
	"skip",
	"abort",
	"retry",
	"allow",
	"deny",
	"是",
	"否",
	"好",
	"好的",
	"确定",
	"确认",
	"取消",
	"继续",
	"执行",
	"跳过",
	"允许",
	"拒绝",
]);

const EPHEMERAL_PROMPT_RE =
	/\b(?:proceed|continue|run now|execute now|delete this|overwrite this|confirm action|go ahead)\b|是否继续|确认执行|立即执行|是否删除|是否覆盖/i;

const REFERENCE_HINT_RE =
	/\b(?:ssh|host|cluster|server|slurm|hpc|conda|venv|endpoint|url|database|genome|reference|index|bucket|registry|path)\b|主机|服务器|集群|算力|节点|环境|数据库|参考基因组|路径|镜像/i;

const HOST_QUESTION_RE = /\b(?:ssh|host|server|cluster|node|machine)\b|主机|服务器|集群|算力节点/i;

const FEEDBACK_HINT_RE =
	/\b(?:preference|prefer|style|format|convention|rule|always|never|workflow|citation|plot|figure|tone|verbose|concise)\b|偏好|风格|格式|规范|规则|习惯|始终|不要|禁止|配色|绘图|引用格式/i;

const USER_HINT_RE =
	/\b(?:language|locale|role|background|expertise|profile)\b|回复语言|语言偏好|身份|研究方向|背景/i;

const GLOBAL_HINT_RE =
	/\b(?:global|all projects|cross-project|default|always use|every project)\b|全局|跨项目|所有项目|默认使用|通用偏好/i;

export interface AskUserAnsweredEvent {
	readonly v: 1;
	readonly sessionId: string;
	readonly request: Omit<AskRequest, "id" | "sessionId">;
	readonly response: AskResponse;
}

export interface AskUserMemoryProposalEntry {
	readonly v: 1;
	readonly traceId: string;
	readonly resolutionKey: string;
	readonly suggestedTitle: string;
	readonly suggestedContent: string;
	readonly basis: MemoryProposalBasis;
	readonly userQuote: string;
	readonly sourceSessionId: string;
	readonly sourceProjectCwd?: string;
	readonly suggestedType: MemoryProposalType;
	readonly suggestedLayer: "project" | "global";
	readonly host?: string;
}

function normalizeProposalText(text: string): string {
	return text.replaceAll(/\s+/gu, " ").trim();
}

/** Matches `@gyoungwe/pi-core`'s `buildProposalResolutionKey` format for cross-entry dedup. */
export function buildProposalResolutionKey(input: {
	readonly traceId?: string;
	readonly name: string;
	readonly body: string;
	readonly type?: MemoryProposalType;
	readonly layer?: "project" | "global";
}): string {
	const payload = JSON.stringify({
		v: 1,
		traceId: input.traceId?.trim() || null,
		type: input.type ?? null,
		layer: input.layer ?? null,
		name: normalizeProposalText(input.name).toLowerCase(),
		body: normalizeProposalText(input.body).toLowerCase(),
	});
	return `rk_${createHash("sha256").update(payload).digest("hex").slice(0, 24)}`;
}

export function normalizeHostAlias(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return HOST_ALIAS_RE.test(trimmed) && !trimmed.includes("..") ? trimmed : undefined;
}

/** True for actual credential values, unsafe control/BiDi characters, or XML/HTML tags (allows benign words like "token"). */
export function containsSecretOrUnsafeContent(text: string): boolean {
	return containsSecretValue(text) || hasUnsafeControlOrInvisibleChar(text) || TAG_ESCAPE_RE.test(text);
}

export function containsSensitiveOrUnsafeContent(text: string): boolean {
	return SENSITIVE_FIELD_RE.test(text) || containsSecretOrUnsafeContent(text);
}

interface AnsweredItem {
	readonly question: AskQuestion;
	readonly values: readonly string[];
	readonly displayValues: readonly string[];
	readonly customText?: string;
	readonly note?: string;
}

function collectAnsweredItems(
	request: Omit<AskRequest, "id" | "sessionId">,
	response: AskResponse,
): AnsweredItem[] {
	if (response.kind !== "answer" || response.mode === "elaborate") return [];
	const items: AnsweredItem[] = [];
	for (const question of request.questions) {
		const answer = response.answers[question.id];
		if (!answer) continue;
		const values = (answer.values ?? []).map((v) => v.trim()).filter(Boolean);
		const displayValues = values.map(
			(value) => question.options.find((opt) => opt.value === value)?.label?.trim() || value,
		);
		const customText = answer.customText?.trim() || undefined;
		const note = answer.note?.trim() || undefined;
		if (displayValues.length === 0 && !customText) continue;
		items.push({ question, values, displayValues, customText, note });
	}
	return items;
}

function isEphemeralConfirmation(
	request: Omit<AskRequest, "id" | "sessionId">,
	items: readonly AnsweredItem[],
): boolean {
	if (items.length !== 1) return false;
	const item = items[0];
	if (!item || item.customText || item.note) return false;
	if (item.values.length !== 1) return false;
	const val = (item.values[0] ?? "").toLowerCase();
	const label = (item.displayValues[0] ?? "").toLowerCase();
	if (NEGATIVE_EPHEMERAL_VALUES.has(val) || NEGATIVE_EPHEMERAL_VALUES.has(label)) return true;
	if (!EPHEMERAL_CONFIRM_VALUES.has(val) && !EPHEMERAL_CONFIRM_VALUES.has(label)) return false;
	const allOptionsEphemeral =
		item.question.options.length > 0 &&
		item.question.options.every(
			(opt) =>
				EPHEMERAL_CONFIRM_VALUES.has(opt.value.trim().toLowerCase()) ||
				EPHEMERAL_CONFIRM_VALUES.has(opt.label.trim().toLowerCase()),
		);
	const header = `${request.title ?? ""} ${item.question.label} ${item.question.prompt}`;
	return EPHEMERAL_PROMPT_RE.test(header) || item.question.options.length <= 2 || allOptionsEphemeral;
}

function extractHost(items: readonly AnsweredItem[]): string | undefined {
	for (const item of items) {
		const qText = `${item.question.id} ${item.question.label} ${item.question.prompt}`;
		if (!HOST_QUESTION_RE.test(qText)) continue;
		for (const candidate of [...item.values, ...(item.customText ? [item.customText] : [])]) {
			const normalized = normalizeHostAlias(candidate);
			if (normalized && !EPHEMERAL_CONFIRM_VALUES.has(normalized.toLowerCase())) return normalized;
		}
	}
	return undefined;
}

function classifyProposal(
	request: Omit<AskRequest, "id" | "sessionId">,
	items: readonly AnsweredItem[],
	host: string | undefined,
): { readonly type: MemoryProposalType; readonly layer: "project" | "global" } {
	const combined = [
		request.title ?? "",
		...items.flatMap((i) => [
			i.question.label,
			i.question.prompt,
			...i.displayValues,
			i.customText ?? "",
			i.note ?? "",
		]),
	].join("\n");
	let type: MemoryProposalType = "project";
	if (host || REFERENCE_HINT_RE.test(combined)) type = "reference";
	else if (USER_HINT_RE.test(combined)) type = "user";
	else if (FEEDBACK_HINT_RE.test(combined)) type = "feedback";
	const layer: "project" | "global" =
		type === "user" || type === "feedback" || GLOBAL_HINT_RE.test(combined) ? "global" : "project";
	return { type, layer };
}

function formatAnswerText(item: AnsweredItem): string {
	const parts = [...item.displayValues];
	if (item.customText) parts.push(item.customText);
	const base = parts.join(" / ");
	return item.note ? `${base} (${item.note})` : base;
}

export function buildAskUserMemoryProposal(input: {
	readonly sessionId: string;
	readonly cwd?: string;
	readonly request: Omit<AskRequest, "id" | "sessionId">;
	readonly response: AskResponse;
}): AskUserMemoryProposalEntry | null {
	const sessionId = input.sessionId.trim();
	if (!sessionId) return null;
	if (input.request.kind === "authorization") return null;
	const items = collectAnsweredItems(input.request, input.response);
	if (items.length === 0 || isEphemeralConfirmation(input.request, items)) return null;

	const rawLines: string[] = [];
	const quoteParts: string[] = [];
	for (const item of items) {
		const label = item.question.label.trim() || item.question.prompt.trim();
		const answerText = formatAnswerText(item);
		const securityBlob = `${input.request.title ?? ""}\n${item.question.id}\n${label}\n${item.question.prompt}\n${answerText}\n${item.values.join(" ")}`;
		if (containsSensitiveOrUnsafeContent(securityBlob)) return null;
		rawLines.push(`- ${label}: ${answerText}`);
		quoteParts.push(`${label}: ${answerText}`);
	}

	const firstItem = items[0];
	const itemHeading = (item: AnsweredItem) => item.question.label.trim() || item.question.prompt.trim();
	const rawTitle =
		input.request.title?.trim() ||
		(items.length === 1 && firstItem
			? `${itemHeading(firstItem)}: ${formatAnswerText(firstItem)}`
			: items.map(itemHeading).filter(Boolean).join(" / "));
	const suggestedTitle = rawTitle.replaceAll(/\s+/g, " ").trim().slice(0, MAX_TITLE_LEN);
	const suggestedContent = rawLines.join("\n").trim();
	const userQuote = quoteParts.join("; ").replaceAll(/\s+/g, " ").trim().slice(0, MAX_USER_QUOTE_LEN);
	if (!suggestedTitle || !suggestedContent || !userQuote) return null;
	if (
		containsSensitiveOrUnsafeContent(suggestedTitle) ||
		containsSensitiveOrUnsafeContent(suggestedContent) ||
		containsSensitiveOrUnsafeContent(userQuote)
	) {
		return null;
	}

	const extractedHost = extractHost(items);
	const { type: suggestedType, layer: suggestedLayer } = classifyProposal(
		input.request,
		items,
		extractedHost,
	);
	const host = suggestedType === "reference" ? extractedHost : undefined;
	const trimmedCwd = input.cwd?.trim();
	const sourceProjectCwd =
		trimmedCwd && !trimmedCwd.includes("\0") && isAbsolute(trimmedCwd) ? trimmedCwd : undefined;
	const traceId = `ask-${createHash("sha256").update(`${sessionId}\0${input.request.toolCallId}\0${suggestedContent}`).digest("hex").slice(0, 16)}`;
	const resolutionKey = buildProposalResolutionKey({
		name: suggestedTitle,
		body: suggestedContent,
		type: suggestedType,
		layer: suggestedLayer,
	});
	return {
		v: 1,
		traceId,
		resolutionKey,
		suggestedTitle,
		suggestedContent,
		basis: "ask-user-confirmed",
		userQuote,
		sourceSessionId: sessionId,
		...(sourceProjectCwd ? { sourceProjectCwd } : {}),
		suggestedType,
		suggestedLayer,
		...(host ? { host } : {}),
	};
}
