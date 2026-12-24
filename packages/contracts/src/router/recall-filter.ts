/**
 * Pure linear O(N) filter for recall titles and excerpts.
 * Excludes raw shell commands, fenced code blocks, code snippets, and noisy log lines
 * so memory titles stay clean and curated.
 */

const SHELL_WRAPPERS = new Set(["sudo", "env", "nohup", "time", "command", "exec"]);

const STRICT_SHELL_COMMANDS = new Set([
	"python3",
	"pip",
	"pip3",
	"chmod",
	"chown",
	"mkdir",
	"rmdir",
	"rm",
	"cp",
	"mv",
	"ln",
	"ls",
	"ll",
	"cd",
	"pwd",
	"grep",
	"rg",
	"awk",
	"sed",
	"xargs",
	"curl",
	"wget",
	"ssh",
	"scp",
	"rsync",
	"npm",
	"npx",
	"pnpm",
	"yarn",
	"bun",
	"deno",
	"tsx",
	"sbatch",
	"squeue",
	"sacct",
	"Rscript",
	"pytest",
	"vitest",
	"jest",
	"tsc",
	"eslint",
	"biome",
	"oxlint",
	"jq",
	"yq",
	"tar",
	"unzip",
	"gzip",
	"gunzip",
	"sqlite3",
	"psql",
	"pkill",
	"htop",
	"bash",
	"zsh",
	"fish",
]);

const CONTEXTUAL_SHELL_COMMANDS = new Set([
	"python",
	"git",
	"gh",
	"docker",
	"kubectl",
	"helm",
	"conda",
	"mamba",
	"uv",
	"sh",
	"go",
	"make",
	"cmake",
	"find",
	"sort",
	"cut",
	"cat",
	"head",
	"tail",
	"echo",
	"export",
	"source",
	"kill",
	"node",
	"java",
	"ruby",
	"perl",
	"touch",
	"tee",
	"wc",
	"ps",
	"df",
	"du",
	"less",
	"more",
	"which",
	"alias",
	"unset",
	"printf",
	"module",
]);

const CODE_PREFIXES = [
	"import ",
	"export const ",
	"export function ",
	"export default ",
	"export class ",
	"export type ",
	"export interface ",
	"const ",
	"let ",
	"var ",
	"function ",
	"async function ",
	"class ",
	"def ",
	"async def ",
	"return ",
	"if (",
	"for (",
	"while (",
	"try {",
	"catch (",
	"select ",
	"insert into ",
	"create table ",
	"update ",
	"delete from ",
];

const LOG_PREFIXES = [
	"tool observation:",
	"[bounded recall",
	"info:",
	"warn:",
	"warning:",
	"error:",
	"debug:",
	"trace:",
	"fatal:",
	"[info]",
	"[warn]",
	"[warning]",
	"[error]",
	"[debug]",
	"traceback (most recent call last):",
	"syntaxerror:",
	"typeerror:",
	"referenceerror:",
	"npm err!",
	"npm warn",
	"err! ",
	"at object.",
	"at function.",
	"at async ",
	"exit code ",
];

const SCRIPT_PATH_PREFIXES = ["./", "../", "~/", "/usr/", "/bin/", "/opt/", "/tmp/", "/var/", "#!/"];

function isDigit(code: number): boolean {
	return code >= 48 && code <= 57;
}

function isEnvAssignment(token: string): boolean {
	const eq = token.indexOf("=");
	if (eq <= 0) return false;
	for (let i = 0; i < eq; i++) {
		const code = token.charCodeAt(i);
		const valid = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || isDigit(code) || code === 95;
		if (!valid || (i === 0 && isDigit(code))) return false;
	}
	return true;
}

function hasShellSyntax(rest: string): boolean {
	return (
		rest.includes(" && ") ||
		rest.includes(" || ") ||
		rest.includes(" | ") ||
		rest.includes(" > ") ||
		rest.includes(" >> ") ||
		rest.includes(" 2>&1") ||
		rest.includes("$(") ||
		rest.includes(" -") ||
		rest.startsWith("-") ||
		rest.includes("./") ||
		rest.includes("../") ||
		rest.includes("~/") ||
		rest.includes(" /") ||
		rest.startsWith("/") ||
		rest.includes(".sh") ||
		rest.includes(".py") ||
		rest.includes(".js") ||
		rest.includes(".ts")
	);
}

function isTimestampedLogLine(trimmed: string): boolean {
	const start = trimmed.startsWith("[") ? 1 : 0;
	if (trimmed.length < start + 16) return false;
	const s = trimmed.slice(start, start + 16);
	const isDate =
		isDigit(s.charCodeAt(0)) &&
		isDigit(s.charCodeAt(1)) &&
		isDigit(s.charCodeAt(2)) &&
		isDigit(s.charCodeAt(3)) &&
		s.charCodeAt(4) === 45 &&
		isDigit(s.charCodeAt(5)) &&
		isDigit(s.charCodeAt(6)) &&
		s.charCodeAt(7) === 45 &&
		isDigit(s.charCodeAt(8)) &&
		isDigit(s.charCodeAt(9));
	if (!isDate) return false;
	const sep = s.charCodeAt(10);
	const isTime =
		(sep === 84 || sep === 32) &&
		isDigit(s.charCodeAt(11)) &&
		isDigit(s.charCodeAt(12)) &&
		s.charCodeAt(13) === 58 &&
		isDigit(s.charCodeAt(14)) &&
		isDigit(s.charCodeAt(15));
	return isTime;
}

function isNoisySingleLine(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed) return false;
	if (trimmed.startsWith("$ ") || trimmed.startsWith("% ")) return true;
	if (SCRIPT_PATH_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return true;
	if (
		(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
		(trimmed.startsWith("[") && trimmed.endsWith("]"))
	) {
		return true;
	}
	const lower = trimmed.toLowerCase();
	if (LOG_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
	if (isTimestampedLogLine(trimmed)) return true;
	if (CODE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
	if (lower.startsWith("from ") && lower.includes(" import ")) return true;
	if (trimmed.includes(" && ") || trimmed.includes(" 2>&1")) return true;

	const tokens = trimmed.split(/\s+/);
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx] ?? "";
		if (!isEnvAssignment(tok) && !SHELL_WRAPPERS.has(tok)) break;
		idx++;
	}
	const cmd = tokens[idx] ?? "";
	if (!cmd) return false;
	if (STRICT_SHELL_COMMANDS.has(cmd)) return true;
	if (CONTEXTUAL_SHELL_COMMANDS.has(cmd)) {
		return hasShellSyntax(tokens.slice(idx + 1).join(" "));
	}
	return false;
}

/** Returns true if text looks like a shell command, fenced code block, code snippet, or noisy log line. */
export function isNoisyRecallText(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	if (trimmed.includes("```") || trimmed.includes("~~~")) return true;
	for (const line of trimmed.split(/\r?\n/)) {
		if (isNoisySingleLine(line)) return true;
	}
	return false;
}

/** Cleans, filters noisy entries, and deduplicates recall titles while preserving order. */
export function cleanRecallTitles(titles: readonly string[], maxItems = 32): string[] {
	const result: string[] = [];
	const seen = new Set<string>();
	for (const raw of titles) {
		const title = raw.trim();
		if (!title || seen.has(title) || isNoisyRecallText(title)) continue;
		seen.add(title);
		result.push(title);
		if (result.length >= maxItems) break;
	}
	return result;
}
