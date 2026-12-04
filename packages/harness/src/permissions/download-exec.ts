import { extractSubstitutions, splitShellSegments } from "./bash-chain.ts";
import { base, commandWords, shellWords } from "./command-words.ts";

/**
 * Download-then-run (T679): code fetched from the network runs before anyone can read it. Pure; reuses the
 * bash-chain split and command-words, and is wired into irreversible.ts. Shapes recognised: a downloader piped
 * into an interpreter (through sudo/env/tee), an interpreter whose code is a `$(…)`/`<(…)` that downloads,
 * PowerShell `iex (irm …)`, and installers handed a URL or git address (`npx <url>`, `pip install git+…`).
 * Downloading to a file and running that file in a later command is not seen.
 */

const DOWNLOADERS = new Set(
	"curl wget fetch http https aria2c xh irm iwr invoke-restmethod invoke-webrequest".split(" "),
);
const INTERPRETER =
	/^(?:sh|bash|zsh|dash|ash|ksh|fish|python[0-9.]*|perl|ruby|node|php|pwsh|powershell|iex|invoke-expression|source|\.|eval)$/;
/** Flags whose value is the code to run (`-c`, `-lc`, `-e`, PowerShell `-Command`). */
const INLINE_CODE = /^-[a-zA-Z]*c[a-zA-Z]*$|^-[eE]$|^--eval$|^--?[cC]ommand$/;
/** Shell `-o pipefail` and Python `-W ignore` take a value that is not the script. */
const SHELL_VALUE_FLAGS = new Set(["-o", "-O", "+o", "+O"]);
const PYTHON_VALUE_FLAGS = new Set(["-W", "-X"]);
/** Output redirections (`>log`, `2>&1`, `&>f`); a bare operator (`>`, `2>>`) takes the next word as target. */
const OUTPUT_REDIRECT = /^(?:\d*|&)>/;
const BARE_REDIRECT = /^(?:\d*|&)>>?[|&]?$/;
const PS_RUN = /^(?:iex|invoke-expression)(?![\w-])/;
const PS_FETCH =
	/(?:^|[^\w-])(?:irm|iwr|invoke-restmethod|invoke-webrequest|curl|wget|downloadstring)(?![\w-])/;
/** A URL or git address (`git+https://…`, `git@host:…`, `github:user/repo`). */
const REMOTE = /:\/\/|^(?:git\+|git@|github:|gitlab:|bitbucket:|gist:)/i;
/** npm reads `user/repo` as a GitHub repository; `@scope/pkg` and `./dir` are not. */
const GITHUB_SHORTHAND = /^\w[\w.-]*\/[\w.-]+(?:#\S*)?$/;
/** pip options whose value is an index, a file or a folder rather than something to install. */
const PIP_VALUE_FLAGS = new Set(
	"-i --index-url --extra-index-url -f --find-links --trusted-host -c --constraint -r --requirement -t --target --prefix --root --src --cache-dir".split(
		" ",
	),
);
const NPX_FLAGS = ["-p", "--package"];
const UVX_FLAGS = ["--from", "--with"];

/** Lower-cased command name without its folder or `.exe` (PowerShell names are case-insensitive). */
export function commandName(words: readonly string[]): string {
	return base(words[0] ?? "")
		.toLowerCase()
		.replace(/\.exe$/, "");
}

const segmentWords = (segment: string) => commandWords(shellWords(segment));

/**
 * Index of the word holding the code: the value of `-c`/`-e`/`-Command`, else the first word that is not an
 * option, an option's value or an output redirection.
 */
function codeIndex(name: string, args: readonly string[]): number {
	const valued = name.startsWith("python") ? PYTHON_VALUE_FLAGS : SHELL_VALUE_FLAGS;
	for (let i = 0; i < args.length; i++) {
		const word = args[i] ?? "";
		if (INLINE_CODE.test(word)) return i + 1;
		if (valued.has(word) || BARE_REDIRECT.test(word)) i++;
		else if (!/^[-+]/.test(word) && !OUTPUT_REDIRECT.test(word) && word !== "<" && word !== "<<<") return i;
	}
	return -1;
}

/** The interpreter reads its program from standard input (`sh`, `bash -s`, `python -`, `iex`, `xargs sh -c`). */
function readsStdin(words: readonly string[]): boolean {
	const args = words.slice(1);
	const at = codeIndex(commandName(words), args);
	const code = args[at];
	return code === undefined || code === "-" || code === "/dev/stdin" || args.slice(0, at).includes("-s");
}

/** An interpreter that reads its program from standard input. */
const stdinInterpreter = (words: readonly string[]) =>
	INTERPRETER.test(commandName(words)) && readsStdin(words);

/** The text runs a downloader in one of its segments. */
const fetches = (text: string) =>
	splitShellSegments(text).some((segment) => DOWNLOADERS.has(commandName(segmentWords(segment))));

/** `bash <(curl …)`, `sh -c "$(curl …)"`, `eval "$(wget -qO- …)"`: the code is what a downloader printed. */
function substitutedDownload(words: readonly string[]): boolean {
	const args = words.slice(1);
	const at = codeIndex(commandName(words), args);
	// `bash <<<"$(curl …)"` keeps the here-string operator on the word
	const code = at < 0 ? "" : args.slice(at).join(" ").replace(/^<+/, "");
	if (!(code.startsWith("$(") || code.startsWith("`"))) return false;
	return fetches(extractSubstitutions(code)[0] ?? "");
}

/**
 * What a run-once tool fetches: the values of its package `flags` and the first positional word (later words
 * are the tool's own arguments). `npx -p`, `pipx run --spec`, `uvx --from`.
 */
function runSpecs(args: readonly string[], flags: readonly string[]): string[] {
	const specs: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const word = args[i] ?? "";
		const joined = flags.find((flag) => word.startsWith(`${flag}=`));
		if (flags.includes(word)) specs.push(args[++i] ?? "");
		else if (joined) specs.push(word.slice(joined.length + 1));
		else if (word === "-c" || word === "--call") i++;
		else if (!word.startsWith("-")) return [...specs, word];
	}
	return specs;
}

/** What pip is asked to install: every non-option word and `-e` value, not index or requirement files. */
function pipSpecs(args: readonly string[]): string[] {
	const specs: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const word = args[i] ?? "";
		if (PIP_VALUE_FLAGS.has(word)) i++;
		else if (!word.startsWith("-")) specs.push(word);
	}
	return specs;
}

/** Installers that fetch and run code from a URL or git address. */
function installsFromNetwork(name: string, args: readonly string[]): boolean {
	const first = args.findIndex((a) => !a.startsWith("-"));
	const sub = args[first] ?? "";
	const rest = args.slice(first + 1);
	const remoteNpx = (specs: string[]) => specs.some((s) => REMOTE.test(s) || GITHUB_SHORTHAND.test(s));
	const remotePip = (specs: string[]) => specs.some((s) => REMOTE.test(s));
	if (["npx", "bunx", "pnpx"].includes(name)) return remoteNpx(runSpecs(args, NPX_FLAGS));
	if (["npm", "pnpm", "yarn"].includes(name) && ["exec", "x", "dlx"].includes(sub))
		return remoteNpx(runSpecs(rest, NPX_FLAGS));
	if (name === "uvx") return remotePip(runSpecs(args, UVX_FLAGS));
	if (name === "uv" && sub === "tool" && ["run", "install"].includes(rest[0] ?? ""))
		return remotePip(rest[0] === "run" ? runSpecs(rest.slice(1), UVX_FLAGS) : pipSpecs(rest.slice(1)));
	if (name === "pipx" && sub === "run") return remotePip(runSpecs(rest, ["--spec"]));
	if (/^pip[0-9.]*$/.test(name) || name === "pipx") return sub === "install" && remotePip(pipSpecs(rest));
	const module = args.indexOf("-m");
	const pip = /^python[0-9.]*$/.test(name) && module >= 0 ? module + 1 : name === "uv" ? first : -1;
	return (
		pip >= 0 && args[pip] === "pip" && args[pip + 1] === "install" && remotePip(pipSpecs(args.slice(pip + 2)))
	);
}

/** One segment's command words (prefixes already stripped) run downloaded code. */
export function downloadExecWords(words: readonly string[]): boolean {
	const name = commandName(words);
	const args = words.slice(1);
	if (PS_RUN.test(words.join(" ").toLowerCase())) return PS_FETCH.test(words.join(" ").toLowerCase());
	return (INTERPRETER.test(name) && substitutedDownload(words)) || installsFromNetwork(name, args);
}

/** Runs of segments joined by `|` or `|&` (located in `chain`, so `&&`, `||` and `;` end a run). */
function pipelines(chain: string, segments: readonly string[]): string[][] {
	const runs: string[][] = [];
	let run: string[] = [];
	let at = 0;
	for (const segment of segments) {
		const start = chain.indexOf(segment, at);
		if (start < 0) break;
		const gap = chain.slice(at, start).trim();
		if (run.length > 0 && gap !== "|" && gap !== "|&") {
			runs.push(run);
			run = [];
		}
		run.push(segment);
		at = start + segment.length;
	}
	if (run.length > 0) runs.push(run);
	return runs;
}

// The last command of a subshell `(curl … | sh)` carries its closing bracket
const pipedWords = (segment: string) => segmentWords(segment.replace(/\)+$/, ""));

/** A downloader, or a command fed by one: `echo "$(curl …)"`, `cat <(curl …)` (rewritten to `$(`). */
const downloads = (segment: string) =>
	DOWNLOADERS.has(commandName(pipedWords(segment))) || extractSubstitutions(segment).some(fetches);

/** `tee >(sh)`, `> >(bash)` (rewritten to `$(`): the output goes to an interpreter reading standard input. */
const feedsInterpreter = (segment: string) =>
	extractSubstitutions(segment).some((inner) => stdinInterpreter(segmentWords(inner)));

/**
 * `curl … | sh`, `wget -qO- … | sudo -E bash -s`, `irm … | iex`, `curl … | tee >(sh)`: a downloader whose
 * output reaches an interpreter reading standard input. `segments` may be a single segment.
 */
export function downloadExecPipeline(chain: string, segments: readonly string[]): string | undefined {
	const hit = pipelines(chain, segments).find((run) => {
		const from = run.findIndex(downloads);
		return (
			from >= 0 &&
			run
				.slice(from)
				.some((segment, i) => (i > 0 && stdinInterpreter(pipedWords(segment))) || feedsInterpreter(segment))
		);
	});
	return hit?.join(" | ");
}
