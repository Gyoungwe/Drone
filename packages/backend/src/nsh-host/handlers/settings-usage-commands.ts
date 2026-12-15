const SAFE_CMD_RE = /^[A-Za-z0-9._+-]{1,48}$/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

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

function splitShellSegments(raw: string): string[] {
	const segments: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i] ?? "";
		if (escaped) {
			cur += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			cur += ch;
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			cur += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === ";" || ch === "\n") {
			if (cur.trim()) segments.push(cur);
			cur = "";
			continue;
		}
		const next = raw[i + 1] ?? "";
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			if (cur.trim()) segments.push(cur);
			cur = "";
			i += 1;
			continue;
		}
		if (ch === "|") {
			if (cur.trim()) segments.push(cur);
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) segments.push(cur);
	return segments;
}

function stripPathPrefix(token: string): string {
	const idx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
	return idx >= 0 ? token.slice(idx + 1) : token;
}

function isSafeCommandName(name: string): boolean {
	if (!name || name === "." || name === ".." || name.includes("=")) return false;
	return SAFE_CMD_RE.test(name);
}

function extractLeadingCommand(segment: string): string | undefined {
	const trimmed = segment.trim();
	if (!trimmed || trimmed.startsWith("#")) return undefined;
	const tokens = trimmed.split(/\s+/);
	let i = 0;
	while (i < tokens.length) {
		const tok = tokens[i] ?? "";
		if (!tok) {
			i += 1;
			continue;
		}
		if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith("(") || tok.startsWith("{")) {
			return undefined;
		}
		if (ENV_ASSIGN_RE.test(tok)) {
			i += 1;
			continue;
		}
		const base = stripPathPrefix(tok);
		if (WRAPPERS.has(base)) {
			const valFlags = WRAPPER_VALUE_FLAGS[base];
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
				if (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(opt)) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		return isSafeCommandName(base) ? base : undefined;
	}
	return undefined;
}

/**
 * Extracts only safe executable basenames from a shell command string.
 * All arguments, paths, URLs, credentials, env values, and quoted literals are discarded.
 */
export function extractSafeCommandNames(raw: unknown): string[] {
	if (typeof raw !== "string" || !raw.trim()) return [];
	const out: string[] = [];
	for (const seg of splitShellSegments(raw)) {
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
		if ((lang === "bash" || lang === "sh" || lang === "shell") && typeof rec.code === "string") {
			return extractSafeCommandNames(rec.code);
		}
	}
	return [];
}
