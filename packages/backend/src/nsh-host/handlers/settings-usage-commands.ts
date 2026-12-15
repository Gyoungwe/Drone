const MAX_COMMAND_SCAN_CHARS = 65_536;
const SAFE_CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,47}$/;
const HAS_LETTER_RE = /[A-Za-z]/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const UNSAFE_CMD_TOKEN_RE = /[:$`(){}'"<>=;|&]|\s/;
const QUOTED_WIN_EXEC_RE = /\.(?:exe|cmd|bat)$/i;
const HEREDOC_DELIM_RE = /^[A-Za-z0-9_.-]+/;

const words = (s: string): ReadonlySet<string> => new Set(s.split(" "));

const WRAPPERS = words(
	"env nohup time nice stdbuf command exec sudo setsid ionice timeout caffeinate chrt taskset",
);
const PREFIX_KEYWORDS = words("if elif while until then do else !");
const IGNORED_KEYWORDS = words("for case select function in fi done esac");

const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
	env: words(
		"-u --unset -C --chdir -S --split-string -a --argv0 --default-signal --ignore-signal --block-signal",
	),
	exec: words("-a"),
	nice: words("-n --adjustment"),
	sudo: words(
		"-u --user -g --group -C --close-from -D --chdir -h --host -p --prompt -r --role -R --chroot -t --type -T --command-timeout -U --other-user",
	),
	stdbuf: words("-i --input -o --output -e --error"),
	time: words("-f --format -o --output"),
	timeout: words("-k --kill-after -s --signal"),
	ionice: words("-c --class -n --classdata -p --pid"),
	chrt: words("-p --pid"),
	taskset: words("-c --cpu-list -p --pid"),
};

const WRAPPER_BOOL_FLAGS: Record<string, ReadonlySet<string>> = {
	env: words("-i -0 -v --ignore-environment --null --debug"),
	exec: words("-c -l"),
	command: words("-p -v -V"),
	sudo: words(
		"-A -b -B -E -H -i -k -K -n -P -S -s -v --askpass --background --bell --preserve-env --set-home --login --non-interactive --stdin --shell --reset-timestamp --remove-timestamp --validate",
	),
	stdbuf: words("-i0 -iL -o0 -oL -e0 -eL"),
	timeout: words("-v --preserve-status --foreground --verbose"),
	time: words("-a -p -q -v --append --portability --quiet --verbose"),
	ionice: words("-t --ignore"),
	setsid: words("-c -f -w --ctty --fork --wait"),
	caffeinate: words("-d -i -m -s -u"),
};

const SHELL_TOOL_NAMES = new Set(["bash", "shell", "run_command", "exec", "terminal"]);

type Frame = "single" | "double" | "backtick" | "cmdsub" | "paren";

function advanceFrame(frames: Frame[], input: string, i: number): number {
	const top = frames.at(-1);
	const ch = input[i] ?? "";
	const next = input[i + 1] ?? "";
	if (top === "single") {
		if (ch === "'") frames.pop();
		return i;
	}
	if (top === "double") {
		if (ch === "\\" && i + 1 < input.length) return i + 1;
		if (ch === '"') frames.pop();
		else if (ch === "$" && next === "(") {
			frames.push("cmdsub");
			return i + 1;
		} else if (ch === "`") {
			frames.push("backtick");
		}
		return i;
	}
	if (top === "backtick") {
		if (ch === "\\" && i + 1 < input.length) return i + 1;
		if (ch === "`") frames.pop();
		return i;
	}
	if (ch === "\\" && i + 1 < input.length) return i + 1;
	if (ch === "'") {
		frames.push("single");
		return i;
	}
	if (ch === '"') {
		frames.push("double");
		return i;
	}
	if (ch === "`") {
		frames.push("backtick");
		return i;
	}
	if (ch === "$" && next === "(") {
		frames.push("cmdsub");
		return i + 1;
	}
	if (top === "cmdsub" || top === "paren") {
		if (ch === "(") frames.push("paren");
		else if (ch === ")") frames.pop();
		return i;
	}
	return -1;
}

function parseHeredocAt(
	input: string,
	start: number,
): { delim: string; stripTabs: boolean; next: number } | null {
	let i = start + 2;
	if (input[i] === "<") return null;
	const stripTabs = input[i] === "-";
	if (stripTabs) i += 1;
	while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
	const ch = input[i];
	if (!ch || ch === "\n" || ch === "\r") return null;
	if (ch === "'" || ch === '"') {
		const nl = input.indexOf("\n", i + 1);
		const end = input.indexOf(ch, i + 1);
		if (end <= i + 1 || (nl >= 0 && end > nl)) return null;
		return { delim: input.slice(i + 1, end), stripTabs, next: end + 1 };
	}
	if (ch === "\\") i += 1;
	const nl = input.indexOf("\n", i);
	const lineRest = nl >= 0 ? input.slice(i, nl) : input.slice(i);
	const m = HEREDOC_DELIM_RE.exec(lineRest);
	return m ? { delim: m[0], stripTabs, next: i + m[0].length } : null;
}

const isCommentBoundary = (prev: string): boolean => !prev || " \t\n\r;|&()<>".includes(prev);

function stripHeredocsAndComments(raw: string): string {
	const input = raw.length > MAX_COMMAND_SCAN_CHARS ? raw.slice(0, MAX_COMMAND_SCAN_CHARS) : raw;
	const frames: Frame[] = [];
	const pending: Array<{ delim: string; stripTabs: boolean }> = [];
	let pendingHead = 0;
	let inHeredocBody = false;
	let out = "";
	let prev = "";

	for (let i = 0; i < input.length; i += 1) {
		if (inHeredocBody) {
			const nl = input.indexOf("\n", i);
			const end = nl >= 0 ? nl : input.length;
			const rawLine = end > i && input[end - 1] === "\r" ? input.slice(i, end - 1) : input.slice(i, end);
			const head = pending[pendingHead];
			const candidate = head?.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
			if (head && candidate === head.delim) {
				pendingHead += 1;
				if (pendingHead >= pending.length) inHeredocBody = false;
			}
			i = end;
			prev = "\n";
			continue;
		}
		const consumed = advanceFrame(frames, input, i);
		if (consumed >= 0) {
			out += input.slice(i, consumed + 1);
			prev = input[consumed] ?? "";
			i = consumed;
			continue;
		}
		const ch = input[i] ?? "";
		if (ch === "#" && isCommentBoundary(prev)) {
			const nl = input.indexOf("\n", i + 1);
			if (nl < 0) break;
			out += "\n";
			prev = "\n";
			if (pendingHead < pending.length) inHeredocBody = true;
			i = nl;
			continue;
		}
		if (ch === "<" && input[i + 1] === "<" && prev !== "<") {
			const hd = parseHeredocAt(input, i);
			if (hd) {
				pending.push({ delim: hd.delim, stripTabs: hd.stripTabs });
				out += " ";
				prev = " ";
				i = hd.next - 1;
				continue;
			}
		}
		out += ch;
		prev = ch;
		if (ch === "\n" && pendingHead < pending.length) inHeredocBody = true;
	}
	return out;
}

function scanShell(input: string, mode: "segments" | "tokens"): string[] {
	const out: string[] = [];
	const frames: Frame[] = [];
	let cur = "";
	const flush = () => {
		if (mode === "segments" ? cur.trim() : cur) out.push(cur);
		cur = "";
	};
	for (let i = 0; i < input.length; i += 1) {
		const consumed = advanceFrame(frames, input, i);
		if (consumed >= 0) {
			cur += input.slice(i, consumed + 1);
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
		cur += ch;
	}
	flush();
	return out;
}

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

function skipWrapperArgs(wrapper: string, tokens: readonly string[], startIdx: number): number | null {
	const valFlags = WRAPPER_VALUE_FLAGS[wrapper];
	const boolFlags = WRAPPER_BOOL_FLAGS[wrapper];
	let i = startIdx;
	while (i < tokens.length) {
		const opt = tokens[i] ?? "";
		if (opt === "--") return i + 1;
		if (opt.startsWith("--")) {
			if (opt.includes("=")) {
				i += 1;
				continue;
			}
			if (valFlags?.has(opt)) {
				i += 2;
				continue;
			}
			if (boolFlags?.has(opt)) {
				i += 1;
				continue;
			}
			return null; // Fail-closed on unknown long wrapper flag.
		}
		if (opt.startsWith("-") && opt.length > 1) {
			if (valFlags?.has(opt)) {
				i += 2;
				continue;
			}
			if (boolFlags?.has(opt)) {
				i += 1;
				continue;
			}
			return null; // Fail-closed on unknown or bundled short wrapper flag.
		}
		if (wrapper === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(opt)) {
			i += 1;
			continue;
		}
		break;
	}
	return i;
}

function extractLeadingCommand(segment: string): string | undefined {
	const trimmed = segment.trim();
	if (!trimmed || trimmed.startsWith("#")) return undefined;
	const tokens = scanShell(trimmed, "tokens");
	let i = 0;
	while (i < tokens.length) {
		const tok = tokens[i] ?? "";
		if (!tok || PREFIX_KEYWORDS.has(tok) || ENV_ASSIGN_RE.test(tok)) {
			i += 1;
			continue;
		}
		if (tok.startsWith("(") || tok.startsWith("{") || IGNORED_KEYWORDS.has(tok)) return undefined;
		const candidate = extractCommandToken(tok);
		if (!candidate) return undefined;
		if (WRAPPERS.has(candidate)) {
			const nextIdx = skipWrapperArgs(candidate, tokens, i + 1);
			if (nextIdx === null) return undefined;
			i = nextIdx;
			continue;
		}
		return candidate;
	}
	return undefined;
}

/**
 * Extracts only safe executable basenames from a shell command string.
 * All arguments, paths, URLs, credentials, env values, heredoc bodies, comments, and quoted literals are discarded.
 */
export function extractSafeCommandNames(raw: unknown): string[] {
	if (typeof raw !== "string" || !raw.trim()) return [];
	const cleaned = stripHeredocsAndComments(raw);
	const out: string[] = [];
	for (const seg of scanShell(cleaned, "segments")) {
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
