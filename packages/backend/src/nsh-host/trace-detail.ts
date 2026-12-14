import { sanitizeErrorMessage } from "./hardening";

const MAX_INLINE_LENGTH = 220;
const MAX_THINKING_LENGTH = 1500;
const MAX_PATH_LENGTH = 80;
const GENERIC_ARG_KEYS = [
	"query",
	"url",
	"doi",
	"path",
	"file_path",
	"action",
	"title",
	"command",
	"name",
	"pattern",
	"task",
] as const;

function truncateText(text: string, maxLen: number): string {
	return text.length > maxLen ? `${text.slice(0, maxLen - 1).trimEnd()}…` : text;
}

function cleanInline(raw: string, maxLen = MAX_INLINE_LENGTH): string | undefined {
	const text = sanitizeErrorMessage(raw)
		.replaceAll(/[\r\n\0]+/g, " ")
		.replaceAll(/\s{2,}/g, " ")
		.trim();
	return text ? truncateText(text, maxLen) : undefined;
}

function shortenPath(raw: string): string | undefined {
	const cleaned = cleanInline(raw, MAX_INLINE_LENGTH);
	if (!cleaned) return undefined;
	const isAbsolute = cleaned.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cleaned);
	const sep = cleaned.includes("\\") && !cleaned.includes("/") ? "\\" : "/";
	const parts = cleaned.split(/[\\/]+/).filter(Boolean);
	if ((isAbsolute && parts.length > 3) || cleaned.length > MAX_PATH_LENGTH) {
		const tail3 = parts.slice(-3).join(sep);
		if (tail3.length <= MAX_PATH_LENGTH) return `…${sep}${tail3}`;
		const tail2 = parts.slice(-2).join(sep);
		return truncateText(`…${sep}${tail2}`, MAX_INLINE_LENGTH);
	}
	return cleaned;
}

function parseRecord(args: unknown): { record?: Record<string, unknown>; rawString?: string } {
	if (args === null || args === undefined) return {};
	if (typeof args === "string") {
		const trimmed = args.trim();
		if (!trimmed) return {};
		if (trimmed.startsWith("{")) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					return { record: parsed as Record<string, unknown> };
				}
			} catch {
				// Fall through to treat as plain string.
			}
		}
		return { rawString: trimmed };
	}
	if (typeof args === "object" && !Array.isArray(args)) {
		return { record: args as Record<string, unknown> };
	}
	return {};
}

function pickString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function pickNumber(record: Record<string, unknown>, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isCommentLine(line: string): boolean {
	return /^(?:\/\/|#|\/\*|\*\/|\*(?:\s|$)|--)/.test(line);
}

function formatCodemode(code: string): string | undefined {
	const lines = code
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return undefined;
	const firstEffective = lines.find((line) => !isCommentLine(line)) ?? lines[0];
	if (!firstEffective) return undefined;
	const extra = Math.max(0, lines.length - 1);
	const suffix = extra > 0 ? ` … (+${extra} 行)` : "";
	const head = cleanInline(firstEffective, Math.max(20, MAX_INLINE_LENGTH - suffix.length));
	return head ? `${head}${suffix}` : undefined;
}

function formatFileAccess(record: Record<string, unknown>): string | undefined {
	const rawPath = pickString(record, "path", "file_path");
	if (!rawPath) return undefined;
	const shortPath = shortenPath(rawPath);
	if (!shortPath) return undefined;
	const offset = pickNumber(record, "offset");
	const limit = pickNumber(record, "limit");
	if (offset !== undefined && limit !== undefined) {
		return truncateText(`${shortPath} (L${offset}–${offset + Math.max(0, limit - 1)})`, MAX_INLINE_LENGTH);
	}
	if (offset !== undefined) return truncateText(`${shortPath} (L${offset}+)`, MAX_INLINE_LENGTH);
	if (limit !== undefined) return truncateText(`${shortPath} (${limit} 行)`, MAX_INLINE_LENGTH);
	return shortPath;
}

function formatSearch(record: Record<string, unknown>): string | undefined {
	const pattern = pickString(record, "pattern", "query");
	const rawPath = pickString(record, "path", "dir");
	const cleanPattern = pattern ? cleanInline(pattern, 120) : undefined;
	const shortPath = rawPath ? shortenPath(rawPath) : undefined;
	if (cleanPattern && shortPath) return truncateText(`${cleanPattern} · ${shortPath}`, MAX_INLINE_LENGTH);
	return cleanPattern ?? shortPath;
}

function formatCapabilityLookup(record: Record<string, unknown>): string | undefined {
	const direct = pickString(record, "query", "name");
	if (direct) return cleanInline(direct);
	const names = record.names;
	if (Array.isArray(names)) {
		const list = names.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
		if (list.length > 0) return cleanInline(list.join(", "));
	}
	return undefined;
}

function formatSubagent(record: Record<string, unknown>): string | undefined {
	const bot = pickString(record, "bot", "agent", "botName");
	const task = pickString(record, "task", "prompt");
	const cleanBot = bot ? cleanInline(bot, 48) : undefined;
	const cleanTask = task ? cleanInline(task, 160) : undefined;
	if (cleanBot && cleanTask) return truncateText(`@${cleanBot}: ${cleanTask}`, MAX_INLINE_LENGTH);
	return cleanTask ?? (cleanBot ? `@${cleanBot}` : undefined);
}

function formatGenericRecord(record: Record<string, unknown>): string | undefined {
	for (const key of GENERIC_ARG_KEYS) {
		const value = pickString(record, key);
		if (!value) continue;
		return key === "path" || key === "file_path" ? shortenPath(value) : cleanInline(value);
	}
	return undefined;
}

export function formatToolArgsSummary(toolName: string, args: unknown): string | undefined {
	const { record, rawString } = parseRecord(args);
	const name = toolName.toLowerCase();

	if (record) {
		if (name === "bash" || name === "exec") {
			const cmd = pickString(record, "command", "cmd");
			return cmd ? cleanInline(`$ ${cmd}`) : undefined;
		}
		if (name === "codemode") {
			const code = pickString(record, "code");
			return code ? formatCodemode(code) : undefined;
		}
		if (name === "read" || name === "write" || name === "edit") {
			return formatFileAccess(record);
		}
		if (name === "find" || name === "grep" || name === "ls") {
			return formatSearch(record);
		}
		if (name === "tool_search" || name === "capability_load") {
			return formatCapabilityLookup(record);
		}
		if (name === "subagent" || /subagent|delegate/.test(name)) {
			return formatSubagent(record);
		}
		return formatGenericRecord(record);
	}

	if (rawString) {
		if (name === "bash" || name === "exec") return cleanInline(`$ ${rawString}`);
		if (name === "read" || name === "write" || name === "edit") return shortenPath(rawString);
		return cleanInline(rawString);
	}
	return undefined;
}

export function formatThinkingDetail(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const bounded = trimmed.length > 2000 ? trimmed.slice(0, 2000) : trimmed;
	const sanitized = sanitizeErrorMessage(bounded)
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n")
		.replaceAll("\0", "")
		.trim();
	if (!sanitized) return undefined;
	return sanitized.length > MAX_THINKING_LENGTH
		? `${sanitized.slice(0, MAX_THINKING_LENGTH - 1).trimEnd()}…`
		: sanitized;
}

export function readReasoningTokens(message: unknown): number {
	if (!message || typeof message !== "object" || !("usage" in message)) return 0;
	const usage = (message as { usage?: unknown }).usage;
	if (!usage || typeof usage !== "object" || !("reasoning" in usage)) return 0;
	const reasoning = (usage as { reasoning?: unknown }).reasoning;
	return typeof reasoning === "number" && Number.isFinite(reasoning) && reasoning > 0 ? reasoning : 0;
}

export function messageHasThinkingBlock(message: unknown): boolean {
	if (!message || typeof message !== "object" || !("content" in message)) return false;
	const content = (message as { content?: unknown }).content;
	return (
		Array.isArray(content) &&
		content.some((block) =>
			Boolean(block && typeof block === "object" && (block as { type?: unknown }).type === "thinking"),
		)
	);
}
