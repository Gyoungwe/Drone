/**
 * "Which command does this segment run" (moved out of irreversible.ts for T679, shared with download-exec.ts).
 * Pure: a quote-aware word split, then prefixes (`VAR=`, sudo, env, xargs…), keywords and subshell brackets
 * are stripped down to the command word. Segments come from bash-chain; nothing here splits a chain.
 */

/** Long options of the prefix commands below that take the next word as their value. */
const LONG_VALUES = new Set(
	"user group host prompt chdir close-from role type other-user command-timeout unset split-string adjustment class classdata pid pgid uid signal kill-after max-args max-lines max-procs delimiter arg-file max-chars process-slot-var input output error interval timeout"
		.split(" ")
		.map((name) => `--${name}`),
);
const KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "("]);
/** Prefix commands: short flags that take a value, and how many positional words follow before the command. */
const WRAPPERS: Record<string, { valueFlags: string; skip: number }> = {
	sudo: { valueFlags: "ugpChDrtUT", skip: 0 },
	doas: { valueFlags: "uC", skip: 0 },
	env: { valueFlags: "uCS", skip: 0 },
	nice: { valueFlags: "n", skip: 0 },
	ionice: { valueFlags: "cnp", skip: 0 },
	timeout: { valueFlags: "sk", skip: 1 },
	xargs: { valueFlags: "InPLdEsa", skip: 0 },
	nohup: { valueFlags: "", skip: 0 },
	time: { valueFlags: "", skip: 0 },
	command: { valueFlags: "", skip: 0 },
	builtin: { valueFlags: "", skip: 0 },
	exec: { valueFlags: "a", skip: 0 },
	stdbuf: { valueFlags: "ioe", skip: 0 },
	busybox: { valueFlags: "", skip: 0 },
	watch: { valueFlags: "n", skip: 0 },
	parallel: { valueFlags: "jSP", skip: 0 },
	chronic: { valueFlags: "", skip: 0 },
	caffeinate: { valueFlags: "tw", skip: 0 },
	unbuffer: { valueFlags: "", skip: 0 },
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Quote-aware word split with quotes and escapes removed; linear in the input. */
export function shellWords(text: string): string[] {
	const words: string[] = [];
	let word = "";
	let started = false;
	let quote: string | null = null;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charAt(i);
		if (quote) {
			if (ch === quote) quote = null;
			else if (ch === "\\" && quote === '"' && i + 1 < text.length) word += text.charAt(++i);
			else word += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			started = true;
		} else if (ch === "$" && (text[i + 1] === "'" || text[i + 1] === '"')) {
			started = true;
		} else if (ch === "\\" && i + 1 < text.length) {
			word += text.charAt(++i);
			started = true;
		} else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
			if (started) words.push(word);
			word = "";
			started = false;
		} else {
			word += ch;
			started = true;
		}
	}
	if (started) words.push(word);
	return words;
}

export const base = (word: string) => word.slice(word.lastIndexOf("/") + 1);

/** Index of the first word after the option words, skipping the value of each `valueFlags` flag. */
export function afterOptions(
	words: readonly string[],
	from: number,
	valueFlags: string,
	env = false,
): number {
	let i = from;
	while (i < words.length) {
		const word = words[i] ?? "";
		if (word === "--") return i + 1;
		if (env && ASSIGNMENT.test(word)) i++;
		else if (word.length > 1 && word.startsWith("-"))
			i += (word.length === 2 && valueFlags.includes(word.charAt(1))) || LONG_VALUES.has(word) ? 2 : 1;
		else return i;
	}
	return i;
}

/** Strip assignments, keywords, subshell brackets and prefix commands down to the command that runs. */
export function commandWords(input: readonly string[]): string[] {
	let words = [...input];
	if (words[0]) words[0] = words[0].replace(/^[({!]+/, "");
	for (;;) {
		const head = words[0];
		if (head === undefined) return words;
		// `case x in a)` and `f() {` put a pattern or a function name before the command
		if (head === "case" || head === "function") {
			const end = words.findIndex((w, i) => i > 0 && (head === "function" || w.endsWith(")")));
			words = end < 0 ? [] : words.slice(end + 1);
			continue;
		}
		if (head === "" || KEYWORDS.has(head) || ASSIGNMENT.test(head) || head.endsWith(")")) {
			words = words.slice(1);
			continue;
		}
		const wrapper = WRAPPERS[base(head)];
		if (!wrapper) return words;
		const at = afterOptions(words, 1, wrapper.valueFlags, base(head) === "env");
		words = words.slice(at + wrapper.skip);
	}
}
