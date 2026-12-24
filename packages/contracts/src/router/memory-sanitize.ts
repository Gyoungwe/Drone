export const MEMORY_SANITIZED_FALLBACK = "（已省略原始命令与宿主诊断信息）";

const HOST_CONTEXT_HEADER_RE = /\[(?:task_failure_context|task_progress_context|host_observations?)\s*:/gi;
const HOST_CONTEXT_JSON_LINE_RE =
	/^\s*\{.*"(:?task_failure_context|task_progress_context|host_observations?|hostObservations)"/i;
const SHELL_PROMPT_LINE_RE = /^\s*[$%]\s+\S/;
const RAW_SHELL_LINE_RE =
	/^\s*(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:cd|bash|sh|zsh|python3?|rscript|node|npm|npx|conda|mamba|sbatch|ssh|scp|rsync|curl|wget|git|docker|kubectl|awk|sed|grep|rg|find|chmod|chown|mkdir|rm|cp|mv)\b/i;
const SHELL_LINE_SIGNAL_RE =
	/(?:&&|\|\||2>&1|\s-[a-z]*c\s|\s--[a-z]|(?:\/(?:Users|home|tmp|private|var|opt)\/|[A-Za-z]:\\))/i;
const INLINE_SHELL_RE =
	/`?(?:cd\s+(?:"[^"\n]+"|'[^'\n]+'|\/[^\s\n]+)\s*&&|(?:bash|sh|zsh)\s+-[a-z]*c\s+(?:"[^"\n]+"|'[^'\n]+'))[^`\n]*`?/gi;

function stripBracketedHostContext(text: string): string {
	let out = "";
	let cursor = 0;
	HOST_CONTEXT_HEADER_RE.lastIndex = 0;
	let match = HOST_CONTEXT_HEADER_RE.exec(text);
	while (match) {
		const start = match.index;
		if (start < cursor) {
			match = HOST_CONTEXT_HEADER_RE.exec(text);
			continue;
		}
		out += text.slice(cursor, start);
		let depth = 0;
		let inString = false;
		let escaped = false;
		let end = text.length;
		for (let i = start; i < text.length; i++) {
			const ch = text[i];
			if (inString) {
				if (escaped) {
					escaped = false;
				} else if (ch === "\\") {
					escaped = true;
				} else if (ch === '"') {
					inString = false;
				}
				continue;
			}
			if (ch === '"') {
				inString = true;
			} else if (ch === "[") {
				depth += 1;
			} else if (ch === "]") {
				depth -= 1;
				if (depth === 0) {
					end = i + 1;
					break;
				}
			}
		}
		if (start === 0 || text[start - 1] === "\n") {
			if (text[end] === "\r" && text[end + 1] === "\n") end += 2;
			else if (text[end] === "\n") end += 1;
		}
		cursor = end;
		HOST_CONTEXT_HEADER_RE.lastIndex = cursor;
		match = HOST_CONTEXT_HEADER_RE.exec(text);
	}
	out += text.slice(cursor);
	return out;
}

function isRawShellCommandLine(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed) return false;
	if (HOST_CONTEXT_JSON_LINE_RE.test(trimmed)) return true;
	if (SHELL_PROMPT_LINE_RE.test(trimmed)) return true;
	if (RAW_SHELL_LINE_RE.test(trimmed) && SHELL_LINE_SIGNAL_RE.test(trimmed)) return true;
	return false;
}

export interface SanitizeMemoryOptions {
	readonly editedByUser?: boolean;
	readonly fallback?: string;
}

/**
 * Strips host diagnostic blocks (`[task_failure_context: ...]`, `[task_progress_context: ...]`)
 * and raw shell command lines from auto-generated memory/recall text.
 * User-edited memories (`editedByUser: true`) are returned untouched.
 */
export function sanitizeMemoryText(text: string, options?: SanitizeMemoryOptions): string {
	if (options?.editedByUser === true) return text;
	if (!text.trim()) return "";
	const withoutHostBlocks = stripBracketedHostContext(text);
	const cleanedLines: string[] = [];
	for (const rawLine of withoutHostBlocks.split(/\r?\n/)) {
		if (isRawShellCommandLine(rawLine)) continue;
		const strippedInline = rawLine.replaceAll(INLINE_SHELL_RE, "").trimEnd();
		if (!strippedInline.trim() && rawLine.trim()) continue;
		cleanedLines.push(strippedInline);
	}
	const collapsed = cleanedLines
		.join("\n")
		.replaceAll(/\n{3,}/g, "\n\n")
		.trim();
	if (!collapsed) return options?.fallback ?? "";
	return collapsed;
}
