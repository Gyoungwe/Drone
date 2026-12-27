export const MEMORY_SANITIZED_FALLBACK = "（已省略原始命令与宿主诊断信息）";

/** Conservative token estimator (CJK/non-ASCII = 1 tok, ASCII ~3.5 chars/tok). */
export function estimateSyncTokens(text: string): number {
	let nonAscii = 0;
	let ascii = 0;
	for (const ch of text) {
		if ((ch.codePointAt(0) ?? 0) > 0x7f) nonAscii += 1;
		else ascii += 1;
	}
	return nonAscii + Math.ceil(ascii / 3.5);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes and control chars is intentional.
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping C0/C1 control chars except tab/newline is intentional.
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const HOST_CONTEXT_HEADER_RE = /\[(?:task_failure_context|task_progress_context|host_observations?)\s*:/gi;
const HOST_CONTEXT_JSON_LINE_RE =
	/^\s*\{.*"(?:task_failure_context|task_progress_context|host_observations?|hostObservations)"/i;
const SHELL_PROMPT_LINE_RE = /^\s*[$%]\s+\S/;
const RAW_SHELL_LINE_RE =
	/^\s*(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:cd|bash|sh|zsh|python3?|rscript|node|npm|npx|conda|mamba|sbatch|ssh|scp|rsync|curl|wget|git|docker|kubectl|awk|sed|grep|rg|find|chmod|chown|mkdir|rm|cp|mv)\b/i;
const SHELL_LINE_SIGNAL_RE =
	/(?:&&|\|\||2>&1|\s-[a-z]*c\s|\s--[a-z]|(?:\/(?:Users|home|tmp|private|var|opt)\/|[A-Za-z]:\\))/i;
const BACKTICK_INLINE_SHELL_RE =
	/`(?:cd\s+(?:"[^"\n]+"|'[^'\n]+'|~?\/[^\s\n]+|\.\.?\/[^\s\n]+)\s*&&|(?:bash|sh|zsh)\s+-[a-z]*c\s+(?:"[^"\n]+"|'[^'\n]+'))[^`\n]*`/gi;
const BARE_INLINE_SHELL_RE =
	/(?:cd\s+(?:"[^"\n]+"|'[^'\n]+'|~?\/[^\s\n]+|\.\.?\/[^\s\n]+)\s*&&\s*(?:"[^"\n]*"|'[^'\n]*'|[A-Za-z0-9_./~:@%+=,-]+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|[A-Za-z0-9_./~:@%+=,-]+))*|(?:bash|sh|zsh)\s+-[a-z]*c\s+(?:"[^"\n]+"|'[^'\n]+'))/gi;
const JSON_CONTINUATION_LINE_RE = /^[ \t]*(?:["{}[\],:]|\]|\})/;

function findHostContextEnd(text: string, start: number): number {
	let depth = 0;
	let plainDepth = 0;
	let inString = false;
	let escaped = false;
	let noQuoteClose = -1;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\n") {
			if (text[i + 1] === "\n") return noQuoteClose !== -1 ? noQuoteClose : i + 1;
			// Single newline followed by non-JSON prose terminates unclosed/truncated host blocks.
			const nextSlice = text.slice(i + 1, i + 32);
			if (!JSON_CONTINUATION_LINE_RE.test(nextSlice)) {
				return noQuoteClose !== -1 ? noQuoteClose : i;
			}
		}
		if (ch === "[") plainDepth += 1;
		else if (ch === "]") {
			plainDepth -= 1;
			if (plainDepth === 0 && noQuoteClose === -1) noQuoteClose = i + 1;
		}
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"' || ch === "\n") {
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
			if (depth === 0) return i + 1;
		}
	}
	return noQuoteClose !== -1 ? noQuoteClose : text.length;
}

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
		let end = findHostContextEnd(text, start);
		if (out.length === 0 || out.endsWith("\n")) {
			if (text[end] === "\n") end += 1;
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
 * Strips host diagnostic blocks (`[task_failure_context: ...]`, `[task_progress_context: ...]`),
 * control/ANSI characters, and raw shell command lines from auto-generated memory/recall text.
 * User-edited memories (`editedByUser: true`) are returned untouched.
 */
export function sanitizeMemoryText(text: string, options?: SanitizeMemoryOptions): string {
	if (options?.editedByUser === true) return text;
	const normalized = text
		.replaceAll(ANSI_ESCAPE_RE, "")
		.replaceAll(/\r\n?/g, "\n")
		.replaceAll(CONTROL_CHARS_RE, "");
	if (!normalized.trim()) return options?.fallback && text.trim() ? options.fallback : "";
	const withoutHostBlocks = stripBracketedHostContext(normalized);
	const cleanedLines: string[] = [];
	let skippingContinuation = false;
	for (const rawLine of withoutHostBlocks.split("\n")) {
		const trimmedEnd = rawLine.trimEnd();
		if (skippingContinuation) {
			skippingContinuation = trimmedEnd.endsWith("\\");
			continue;
		}
		if (isRawShellCommandLine(rawLine)) {
			skippingContinuation = trimmedEnd.endsWith("\\");
			continue;
		}
		const strippedInline = rawLine
			.replaceAll(BACKTICK_INLINE_SHELL_RE, "")
			.replaceAll(BARE_INLINE_SHELL_RE, "")
			.replaceAll(/[ \t]{2,}/g, " ")
			.trimEnd();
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
