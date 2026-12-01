import { collectBashCandidates, splitShellSegments } from "./bash-chain";

/**
 * Fixed list of commands that cannot be undone (or spend quota), asked in default mode whatever the
 * rules say (T674, work rule 7). Pure; reuses the bash-chain split and only adds "which command does this
 * segment run": prefixes (`VAR=`, sudo, env, xargs…), paths (`/bin/rm`), `sh -c`, `find -exec` and the
 * remote command of `ssh host '…'`. Commands built at run time (variables, `$(…)` as the command name) are
 * not recognised; they keep the normal rules.
 */

export type IrreversibleKind =
	| "deleteFolder"
	| "discardChanges"
	| "forcePush"
	| "clusterSubmit"
	| "clusterCancel"
	| "remoteDelete"
	| "tooDeep";

export interface IrreversibleHit {
	kind: IrreversibleKind;
	/** The segment that matched (for logs and tests). */
	segment: string;
}

const MESSAGES: Record<IrreversibleKind, string> = {
	deleteFolder:
		"这条命令会删除整个目录，删除后无法恢复。\nThis command deletes a whole folder; it cannot be undone.",
	discardChanges:
		"这条命令会丢掉还没提交的改动，丢掉后无法恢复。\nThis command throws away uncommitted changes; they cannot be recovered.",
	forcePush:
		"这条命令会强行改写或删除远程仓库里的分支，别人的提交可能被覆盖，无法撤销。\nThis command overwrites or deletes branches on the remote repository; it cannot be undone.",
	clusterSubmit:
		"这条命令会向计算集群提交作业，会占用配额或产生费用。\nThis command submits a job to a compute cluster; it uses quota or costs money.",
	clusterCancel:
		"这条命令会取消集群上的作业，已经跑的进度无法恢复。\nThis command cancels a cluster job; its progress cannot be recovered.",
	remoteDelete:
		"这条命令会删除远程主机、云存储或集群上的数据，删除后无法恢复。\nThis command deletes data on a remote machine, cloud storage or cluster; it cannot be undone.",
	tooDeep:
		"这条命令一层套一层，看不清会不会删除数据或产生费用，请先确认。\nThis command is nested too deeply to tell whether it deletes data or costs money; please check it.",
};

/** Plain-language reason shown first in the question. */
export function irreversibleMessage(kind: IrreversibleKind): string {
	return MESSAGES[kind];
}

const MAX_DEPTH = 6;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "fish"]);
/** Commands that run their `-c` argument as a shell script. */
const SCRIPT_RUNNERS = new Set([...SHELLS, "su", "runuser", "script", "flock"]);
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
const SUBMIT = new Set(["sbatch", "srun", "salloc", "qsub", "bsub"]);
const CANCEL = new Set(["scancel", "qdel", "bkill"]);
const RCLONE_DELETES = new Set(["delete", "deletefile", "purge", "sync", "rmdir", "rmdirs"]);
const SSH_VALUE_FLAGS = "BbcDEeFIiJLlmOopQRSWw";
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

const base = (word: string) => word.slice(word.lastIndexOf("/") + 1);
const shortFlag = (word: string, letters: RegExp) => /^-[A-Za-z]+$/.test(word) && letters.test(word.slice(1));
const positional = (args: readonly string[]) => args.filter((a) => !a.startsWith("-"));

/** Index of the first word after the option words, skipping the value of each `valueFlags` flag. */
function afterOptions(words: readonly string[], from: number, valueFlags: string, env = false): number {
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
function commandWords(input: readonly string[]): string[] {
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

function rmKind(args: readonly string[], remote: boolean): IrreversibleKind | undefined {
	const end = args.indexOf("--");
	const recursive = (end < 0 ? args : args.slice(0, end)).some(
		(a) => (a.length > 2 && "--recursive".startsWith(a)) || shortFlag(a, /[rR]/),
	);
	return remote ? "remoteDelete" : recursive ? "deleteFolder" : undefined;
}

function findKind(args: readonly string[], remote: boolean, depth: number): IrreversibleKind | undefined {
	if (args.includes("-delete")) return "deleteFolder";
	for (let i = 0; i < args.length; i++) {
		if (!["-exec", "-execdir", "-ok", "-okdir"].includes(args[i] ?? "")) continue;
		const rest = args.slice(i + 1);
		const end = rest.findIndex((a) => a === ";" || a === "+");
		const sub = end < 0 ? rest : rest.slice(0, end);
		if (["rm", "rmdir"].includes(base(sub[0] ?? ""))) return "deleteFolder";
		const nested = wordsKind(sub, remote, depth + 1);
		if (nested) return nested;
	}
	return undefined;
}

function gitKind(input: readonly string[], remote: boolean, depth: number): IrreversibleKind | undefined {
	let args = input;
	let i = 0;
	const aliases = new Map<string, string>();
	while (i < args.length && (args[i] ?? "").startsWith("-")) {
		const alias = args[i] === "-c" ? /^alias\.([^=]+)=(.*)$/s.exec(args[i + 1] ?? "") : null;
		if (alias?.[1]) aliases.set(alias[1], alias[2] ?? "");
		i += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(args[i] ?? "") ? 2 : 1;
	}
	// `git -c alias.p='push -f' p`: expand the alias given on the same command line
	const body = aliases.get(args[i] ?? "");
	if (body?.startsWith("!")) return firstHit(body.slice(1), remote, depth + 1)?.kind;
	if (body !== undefined) args = [...args.slice(0, i), ...shellWords(body), ...args.slice(i + 1)];
	const rest = args.slice(i + 1);
	const has = (...words: string[]) => rest.some((a) => words.includes(a));
	switch (args[i]) {
		case "push":
			return rest.some(
				(a) => /^--(?:force|delete|mirror|prune)/.test(a) || shortFlag(a, /[fd]/) || /^[+:]/.test(a),
			)
				? "forcePush"
				: undefined;
		case "clean":
			return rest.some((a) => shortFlag(a, /[dxX]/)) ? "deleteFolder" : undefined;
		case "reset":
			return has("--hard") ? "discardChanges" : undefined;
		case "checkout":
			return has("--", ".", "-f", "--force") ? "discardChanges" : undefined;
		case "restore": {
			const staged = rest.some((a) => a === "--staged" || shortFlag(a, /S/));
			const worktree = rest.some((a) => a === "--worktree" || shortFlag(a, /W/));
			return !staged || worktree ? "discardChanges" : undefined;
		}
		default:
			return undefined;
	}
}

/** Object storage, sync and cluster deletions. */
function storageKind(name: string, args: readonly string[]): IrreversibleKind | undefined {
	const pos = positional(args);
	const after = (word: string) => pos[pos.indexOf(word) + 1] ?? "";
	const hit =
		(name === "aws" &&
			((pos.includes("s3") &&
				(["rm", "rb"].includes(after("s3")) || (after("s3") === "sync" && args.includes("--delete")))) ||
				(pos.includes("s3api") && after("s3api").startsWith("delete-")))) ||
		(name === "gsutil" &&
			(pos.includes("rm") || (pos.includes("rsync") && args.some((a) => shortFlag(a, /d/))))) ||
		(name === "gcloud" &&
			pos.includes("storage") &&
			(pos.includes("rm") || pos.includes("delete") || args.some((a) => a.startsWith("--delete")))) ||
		(name === "rclone" && pos.some((p) => RCLONE_DELETES.has(p))) ||
		(name === "rsync" && args.some((a) => /^--(?:del|remove-source-files)/.test(a))) ||
		(name === "kubectl" && pos.includes("delete"));
	return hit ? "remoteDelete" : undefined;
}

function sshKind(args: readonly string[], depth: number): IrreversibleKind | undefined {
	const host = afterOptions(args, 0, SSH_VALUE_FLAGS);
	const words = args.slice(host + 1);
	const remote = (words[0] === "--" ? words.slice(1) : words).join(" ");
	const inner = remote ? firstHit(remote, true, depth + 1)?.kind : undefined;
	return inner === "deleteFolder" ? "remoteDelete" : inner;
}

function wordsKind(input: readonly string[], remote: boolean, depth: number): IrreversibleKind | undefined {
	// Deeper than any real command: ask rather than guess
	if (depth > MAX_DEPTH) return "tooDeep";
	const words = commandWords(input);
	const name = base(words[0] ?? "");
	const args = words.slice(1);
	const flag = SCRIPT_RUNNERS.has(name)
		? args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$|^--command$/.test(a))
		: -1;
	if (flag >= 0 || SHELLS.has(name)) {
		const script = flag < 0 ? undefined : args[flag + 1];
		return script ? firstHit(script, remote, depth + 1)?.kind : undefined;
	}
	if (name === "flock") return wordsKind(args.slice(afterOptions(args, 0, "wE") + 1), remote, depth + 1);
	if (name === "eval") return firstHit(args.join(" "), remote, depth + 1)?.kind;
	if (name === "rm") return rmKind(args, remote);
	if (name === "rmdir") return remote ? "remoteDelete" : "deleteFolder";
	if (name === "find") return findKind(args, remote, depth);
	if (name === "git") return gitKind(args, remote, depth);
	if (SUBMIT.has(name)) return "clusterSubmit";
	if (CANCEL.has(name)) return "clusterCancel";
	if (name === "ssh") return sshKind(args, depth);
	return storageKind(name, args);
}

function firstHit(command: string, remote: boolean, depth: number): IrreversibleHit | undefined {
	for (const candidate of collectBashCandidates(command)) {
		// Multi-segment candidates (the whole chain) are covered by their own segments.
		if (splitShellSegments(candidate).length !== 1) continue;
		const kind = wordsKind(shellWords(candidate), remote, depth);
		if (kind) return { kind, segment: candidate };
	}
	return undefined;
}

/** First segment of `command` that runs a command on the fixed list, or undefined. */
export function irreversibleCommand(command: string): IrreversibleHit | undefined {
	// Process substitution `<(…)`/`>(…)` runs like `$(…)`; rewritten here only, not in the shared split
	return firstHit(command.replace(/[<>]\(/g, "$("), false, 0);
}
