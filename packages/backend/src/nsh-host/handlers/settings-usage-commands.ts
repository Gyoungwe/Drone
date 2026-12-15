const SAFE_CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,47}$/;
const HAS_LETTER_RE = /[A-Za-z]/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const UNSAFE_CMD_TOKEN_RE = /[:$`(){}'"<>=;|&]|\s/;
const QUOTED_WIN_EXEC_RE = /\.(?:exe|cmd|bat)$/i;
const HEREDOC_DELIM_RE = /^[A-Za-z0-9_.-]+/;

const WRAPPERS = new Set([
	"env",
	"nohup",
	"time",
	"nice",
	"stdbuf",
	"command",
	"exec",
	"sudo",
	"setsid",
	"ionice",
	"timeout",
	"caffeinate",
	"chrt",
	"taskset",
]);

const PREFIX_KEYWORDS = new Set(["if", "elif", "while", "until", "then", "do", "else", "!"]);
const IGNORED_KEYWORDS = new Set(["for", "case", "select", "function", "in", "fi", "done", "esac"]);

const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
	env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
	nice: new Set(["-n", "--adjustment"]),
	sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-T", "-U"]),
	stdbuf: new Set(["-i", "-o", "-e"]),
	timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
	ionice: new Set(["-c", "-n", "-p"]),
	chrt: new Set(["-p"]),
	taskset: new Set(["-c", "-p"]),
};

const SHELL_TOOL_NAMES = new Set(["bash", "shell", "run_command", "exec", "terminal"]);

function parseHeredocAt(
	line: string,
	start: number,
): { delim: string; stripTabs: boolean; next: number } | null {
	let i = start + 2;
	if (line[i] === "<") return null;
	const stripTabs = line[i] === "-";
	if (stripTabs) i += 1;
	while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
	const ch = line[i];
	if (!ch) return null;
	if (ch === "'" || ch === '"') {
		const end = line.indexOf(ch, i + 1);
		if (end <= i + 1) return null;
		return { delim: line.slice(i + 1, end), stripTabs, next: end + 1 };
	}
	if (ch === "\\") i += 1;
	const m = HEREDOC_DELIM_RE.exec(line.slice(i));
	return m ? { delim: m[0], stripTabs, next: i + m[0].length } : null;
}

function collectLineHeredocs(line: string): Array<{ delim: string; stripTabs: boolean }> {
	const found: Array<{ delim: string; stripTabs: boolean }> = [];
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i] ?? "";
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && i + 1 < line.length) i += 1;
			else if (ch === '"') quote = null;
			continue;
		}
		if (ch === "\\" && i + 1 < line.length) {
			i += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "#") break;
		if (ch === "<" && line[i + 1] === "<" && (i === 0 || line[i - 1] !== "<")) {
			const parsed = parseHeredocAt(line, i);
			if (parsed) {
				found.push({ delim: parsed.delim, stripTabs: parsed.stripTabs });
				i = parsed.next - 1;
			}
		}
	}
	return found;
}

function stripHeredocs(raw: string): string {
	const lines = raw.split(/\r?\n/);
	const kept: string[] = [];
	const pending: Array<{ delim: string; stripTabs: boolean }> = [];
	for (const line of lines) {
		if (pending.length > 0) {
			const head = pending[0];
			const candidate = head?.stripTabs ? line.replace(/^\t+/, "") : line;
			if (head && candidate === head.delim) pending.shift();
			continue;
		}
		kept.push(line);
		for (const hd of collectLineHeredocs(line)) pending.push(hd);
	}
	return kept.join("\n");
}

interface ShellScanState {
	quote: "'" | '"' | null;
	inBacktick: boolean;
	parenDepth: number;
	cur: string;
}

function advanceQuotedOrSubst(
	st: ShellScanState,
	input: string,
	i: number,
	mode: "segments" | "tokens",
): number {
	const ch = input[i] ?? "";
	const next = input[i + 1] ?? "";
	if (st.quote === "'") {
		if (ch === "'") st.quote = null;
		st.cur += ch;
		return i;
	}
	if (st.quote === '"' || st.inBacktick) {
		if (ch === "\\" && i + 1 < input.length) {
			st.cur += ch + next;
			return i + 1;
		}
		if (st.quote === '"' && ch === '"') st.quote = null;
		else if (st.inBacktick && ch === "`") st.inBacktick = false;
		st.cur += ch;
		return i;
	}
	const keepEsc =
		mode === "segments" ? i + 1 < input.length : i + 1 < input.length && /[\s'"\\$`]/.test(next);
	if (ch === "\\" && keepEsc) {
		st.cur += ch + next;
		return i + 1;
	}
	if (ch === "'" || ch === '"') {
		st.quote = ch;
		st.cur += ch;
		return i;
	}
	if (ch === "`") {
		st.inBacktick = true;
		st.cur += ch;
		return i;
	}
	if (ch === "$" && next === "(") {
		st.parenDepth += 1;
		st.cur += "$(";
		return i + 1;
	}
	if (st.parenDepth > 0) {
		if (ch === "(") st.parenDepth += 1;
		else if (ch === ")") st.parenDepth -= 1;
		st.cur += ch;
		return i;
	}
	return -1;
}

function scanShell(input: string, mode: "segments" | "tokens"): string[] {
	const out: string[] = [];
	const st: ShellScanState = { quote: null, inBacktick: false, parenDepth: 0, cur: "" };
	const flush = () => {
		if (mode === "segments" ? st.cur.trim() : st.cur) out.push(st.cur);
		st.cur = "";
	};
	for (let i = 0; i < input.length; i += 1) {
		const consumed = advanceQuotedOrSubst(st, input, i, mode);
		if (consumed >= 0) {
			i = consumed;
			continue;
		}
		const ch = input[i] ?? "";
		const next = input[i + 1] ?? "";
		if (mode === "segments") {
			if (ch === ";" || ch === "\n" || ch === "|") {
				flush();
				if (ch === "|" && next === "|") i += 1;
				continue;
			}
			if (ch === "&" && next === "&") {
				flush();
				i += 1;
				continue;
			}
		} else if (/\s/.test(ch)) {
			flush();
			continue;
		}
		st.cur += ch;
	}
	flush();
	return out;
}

const splitShellSegments = (raw: string): string[] => scanShell(raw, "segments");
const tokenizeSegment = (segment: string): string[] => scanShell(segment, "tokens");

function stripPathPrefix(token: string): string {
	const idx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
	return idx >= 0 ? token.slice(idx + 1) : token;
}

function isSafeCommandName(name: string): boolean {
	if (!name || name === "." || name === ".." || name.includes("=")) return false;
	return SAFE_CMD_RE.test(name) && HAS_LETTER_RE.test(name);
}

function extractCommandToken(tok: string): string | undefined {
	if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
		const inner = tok.slice(1, -1);
		if (
			!inner ||
			inner.includes("://") ||
			/[$`(){}=;|&<>]/.test(inner) ||
			(!inner.includes("/") && !inner.includes("\\"))
		) {
			return undefined;
		}
		const base = stripPathPrefix(inner);
		return QUOTED_WIN_EXEC_RE.test(base) && isSafeCommandName(base) ? base : undefined;
	}
	if (tok.includes("://")) return undefined;
	const isWinDrivePath = /^[A-Za-z]:\\/.test(tok);
	const checkTarget = isWinDrivePath ? tok.slice(2) : tok;
	if (UNSAFE_CMD_TOKEN_RE.test(checkTarget)) return undefined;
	const base = stripPathPrefix(tok);
	return isSafeCommandName(base) ? base : undefined;
}

function extractLeadingCommand(segment: string): string | undefined {
	const trimmed = segment.trim();
	if (!trimmed || trimmed.startsWith("#")) return undefined;
	const tokens = tokenizeSegment(trimmed);
	let i = 0;
	while (i < tokens.length) {
		const tok = tokens[i] ?? "";
		if (!tok) {
			i += 1;
			continue;
		}
		if (tok.startsWith("(") || tok.startsWith("{")) return undefined;
		if (PREFIX_KEYWORDS.has(tok)) {
			i += 1;
			continue;
		}
		if (IGNORED_KEYWORDS.has(tok)) return undefined;
		if (ENV_ASSIGN_RE.test(tok)) {
			i += 1;
			continue;
		}
		const candidate = extractCommandToken(tok);
		if (!candidate) return undefined;
		if (WRAPPERS.has(candidate)) {
			const valFlags = WRAPPER_VALUE_FLAGS[candidate];
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i] ?? "";
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt.startsWith("-")) {
					i += valFlags?.has(opt) ? 2 : 1;
					continue;
				}
				if (candidate === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(opt)) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		return candidate;
	}
	return undefined;
}

/**
 * Extracts only safe executable basenames from a shell command string.
 * All arguments, paths, URLs, credentials, env values, heredoc bodies, and quoted literals are discarded.
 */
export function extractSafeCommandNames(raw: unknown): string[] {
	if (typeof raw !== "string" || !raw.trim()) return [];
	const out: string[] = [];
	for (const seg of splitShellSegments(stripHeredocs(raw))) {
		const name = extractLeadingCommand(seg);
		if (name) out.push(name);
	}
	return out;
}

export function extractCommandsFromToolCall(toolName: string, args: unknown): string[] {
	if (!args || typeof args !== "object" || Array.isArray(args)) return [];
	const rec = args as Record<string, unknown>;
	const lower = toolName.toLowerCase();
	if (SHELL_TOOL_NAMES.has(lower)) {
		return extractSafeCommandNames(rec.command ?? rec.cmd);
	}
	if (lower === "run_code") {
		if (typeof rec.command === "string") return extractSafeCommandNames(rec.command);
		const lang = typeof rec.language === "string" ? rec.language.toLowerCase() : "";
		if (
			(lang === "bash" || lang === "sh" || lang === "shell" || lang === "zsh") &&
			typeof rec.code === "string"
		) {
			return extractSafeCommandNames(rec.code);
		}
	}
	return [];
}
