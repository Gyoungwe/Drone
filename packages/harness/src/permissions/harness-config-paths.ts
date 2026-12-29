import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, posix, resolve, sep } from "node:path";
import { canonicalizeTargetSync, isInsideRoot, toolTargetPath } from "./paths.ts";

const MAX_SYMLINK_HOPS = 40;

const GLOBAL_PROTECTED_SUBDIRS = ["harness", "ui-overrides"] as const;

const BASH_PROTECTED_PATTERNS = [
	/drone\/(?:harness|ui-overrides)(?:\/|$|[\s"'`;|&>)])/iu,
	/drone-(?:harness|ui|ui-views)\.json/iu,
	/drone-prompts(?:\/|$|[\s"'`;|&>)])/iu,
	/(?:^|[\s/;|&><(=:`"'])(?:\.seal\.json|\.drone-ui(?:-views)?\.seal\.json)(?:$|[\s"'`;|&>)])/iu,
	/\.pi\/(?:\.history|\.drone-ui(?:-views)?\.history)(?:\/|$|[\s"'`;|&>)])/iu,
	/\.pi\/(?:drone[-_*?[]|[^\s;|&><]*[*?[\]][^\s;|&><]*(?:harness|ui|prompt|seal|hist)|\.(?:sea|hist|drone-ui)[*?[])/iu,
	/drone\/(?:[hu][*?[]|[*?[\]][^\s;|&><]*(?:arness|i-overrides|override|seal|hist))/iu,
	/\.pi\/(?:\$|\$\{|`|\$\()/iu,
	/drone\/(?:\$|\$\{|`|\$\()/iu,
];

const BASH_COMMAND_WRAPPERS = new Set([
	"command",
	"builtin",
	"env",
	"sudo",
	"nohup",
	"time",
	"exec",
	"nice",
	"ionice",
	"timeout",
]);

const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
	env: new Set(["-u", "--unset", "-c", "--chdir", "-s", "--split-string"]),
	sudo: new Set(["-u", "-g", "-p", "-r", "-t", "-c", "-h"]),
	nice: new Set(["-n"]),
	timeout: new Set(["-k", "-s", "--kill-after", "--signal"]),
};

const DESTRUCTIVE_BASH_COMMANDS = new Set([
	"rm",
	"rmdir",
	"mv",
	"cp",
	"ln",
	"rsync",
	"chmod",
	"chown",
	"unlink",
	"tar",
	"install",
	"truncate",
]);

function normalizePosixLower(path: string): string {
	const collapsed = posix.normalize(path.normalize("NFC").replaceAll("\\", "/")).toLowerCase();
	return collapsed.length > 1 ? collapsed.replace(/\/+$/u, "") : collapsed;
}

function isProtectedProjectSegment(path: string): boolean {
	const parts = normalizePosixLower(path).split("/");
	for (let i = 0; i < parts.length; i++) {
		if (parts[i] !== ".pi") continue;
		const next = parts[i + 1];
		if (
			next === "drone-harness.json" ||
			next === "drone-prompts" ||
			next === ".seal.json" ||
			next === ".history" ||
			next === "drone-ui.json" ||
			next === ".drone-ui.seal.json" ||
			next === ".drone-ui.history" ||
			next === "drone-ui-views.json" ||
			next === ".drone-ui-views.seal.json" ||
			next === ".drone-ui-views.history"
		) {
			return true;
		}
	}
	return false;
}

function isProtectedGlobalHarnessPath(agentDir: string, candidate: string): boolean {
	const targetNorm = normalizePosixLower(candidate);
	for (const subdir of GLOBAL_PROTECTED_SUBDIRS) {
		const rawRoot = resolve(agentDir, "drone", subdir);
		const realRoot = canonicalizeTargetSync(rawRoot) ?? rawRoot;
		const rootNorms = [normalizePosixLower(rawRoot), normalizePosixLower(realRoot)];
		if (rootNorms.some((root) => targetNorm === root || targetNorm.startsWith(`${root}/`))) {
			return true;
		}
		if (isInsideRoot(rawRoot, candidate) || isInsideRoot(realRoot, candidate)) return true;
	}
	return false;
}

function isProtectedCandidate(candidate: string, agentDir: string): boolean {
	return isProtectedGlobalHarnessPath(agentDir, candidate) || isProtectedProjectSegment(candidate);
}

/**
 * Walks path segments expanding every symlink (including dangling symlinks whose target does not
 * exist yet). Returns `null` on symlink loops or unreadable stat errors so callers fail closed.
 */
function resolveSymlinkChain(startPath: string): string[] | null {
	let current = resolve(startPath);
	const visited = [current];
	let hops = 0;
	for (;;) {
		const parsed = parse(current);
		const parts = current
			.slice(parsed.root.length)
			.split(sep)
			.filter((part) => part.length > 0);
		let prefix = parsed.root;
		let redirected = false;
		for (let i = 0; i < parts.length; i++) {
			prefix = join(prefix, parts[i] ?? "");
			let info: ReturnType<typeof lstatSync>;
			try {
				info = lstatSync(prefix);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
				return null;
			}
			if (!info.isSymbolicLink()) continue;
			hops += 1;
			if (hops > MAX_SYMLINK_HOPS) return null;
			let target: string;
			try {
				target = readlinkSync(prefix);
			} catch {
				return null;
			}
			const linkedBase = isAbsolute(target) ? resolve(target) : resolve(dirname(prefix), target);
			current = resolve(linkedBase, ...parts.slice(i + 1));
			visited.push(current);
			redirected = true;
			break;
		}
		if (!redirected) return visited;
	}
}

function collectHardlinkProtectedFiles(agentDir: string, base: string | undefined): string[] {
	const files: string[] = [];
	const pushDirFiles = (dir: string) => {
		try {
			for (const name of readdirSync(dir)) files.push(join(dir, name));
		} catch {
			// directory absent
		}
	};
	for (const subdir of GLOBAL_PROTECTED_SUBDIRS) {
		const globalDir = resolve(agentDir, "drone", subdir);
		files.push(join(globalDir, "override.json"), join(globalDir, ".seal.json"));
		pushDirFiles(join(globalDir, ".history"));
		if (subdir === "ui-overrides") {
			const viewsDir = join(globalDir, "views");
			files.push(join(viewsDir, "views.json"), join(viewsDir, ".seal.json"));
			pushDirFiles(join(viewsDir, ".history"));
		}
	}
	if (base) {
		const piDir = resolve(base, ".pi");
		files.push(
			join(piDir, "drone-harness.json"),
			join(piDir, ".seal.json"),
			join(piDir, "drone-ui.json"),
			join(piDir, ".drone-ui.seal.json"),
			join(piDir, "drone-ui-views.json"),
			join(piDir, ".drone-ui-views.seal.json"),
		);
		pushDirFiles(join(piDir, "drone-prompts"));
		pushDirFiles(join(piDir, ".history"));
		pushDirFiles(join(piDir, ".drone-ui.history"));
		pushDirFiles(join(piDir, ".drone-ui-views.history"));
	}
	return files;
}

function matchesProtectedHardlink(targetPath: string, agentDir: string, base: string | undefined): boolean {
	let targetStat: ReturnType<typeof lstatSync>;
	try {
		targetStat = lstatSync(targetPath);
	} catch {
		return false;
	}
	if (!targetStat.isFile() || targetStat.nlink <= 1) return false;
	for (const candidate of collectHardlinkProtectedFiles(agentDir, base)) {
		try {
			const stat = lstatSync(candidate);
			if (stat.isFile() && stat.dev === targetStat.dev && stat.ino === targetStat.ino) return true;
		} catch {
			// skip missing protected file
		}
	}
	return false;
}

export function isProtectedHarnessPath(rawPath: string, agentDir: string, base: string | undefined): boolean {
	let resolved: string | null;
	try {
		resolved = toolTargetPath(rawPath, base ?? process.cwd());
	} catch {
		return true;
	}
	if (!resolved) return false;
	if (isProtectedCandidate(resolved, agentDir)) return true;
	const canonical = canonicalizeTargetSync(resolved);
	if (canonical) {
		if (isProtectedCandidate(canonical, agentDir)) return true;
		if (matchesProtectedHardlink(canonical, agentDir, base)) return true;
	}
	const chain = resolveSymlinkChain(resolved);
	if (!chain) return true;
	return chain.some((candidate) => isProtectedCandidate(candidate, agentDir));
}

function collapseSlashes(text: string): string {
	return text
		.normalize("NFC")
		.replaceAll("\\", "/")
		.toLowerCase()
		.replaceAll(/\/+/gu, "/")
		.replaceAll("/./", "/");
}

function normalizeBashViews(command: string): [string, string, string] {
	const raw = collapseSlashes(command);
	const dequoted = collapseSlashes(command.replaceAll(/["']/gu, ""));
	const unescaped = collapseSlashes(command.replaceAll(/\\([^\s])/gu, "$1").replaceAll(/["']/gu, ""));
	return [raw, dequoted, unescaped];
}

function expandHomeVars(token: string): string {
	return token.replace(/^\$\{?HOME\}?(?=\/|\\|$)/u, homedir());
}

function splitBashSegments(command: string): string[] {
	return command.split(/(?:&&|\|\||;|\||\n|\$\(|`|\(|\)|(?<!\$)(?:^|(?<=[\s;|&(]))\{|\}(?=$|[\s;|&)]))/u);
}

function tokenizeBashSegment(segment: string): string[] {
	const cleaned = segment.replaceAll(/[0-9&]*>>?|[0-9&]*</gu, " ").replaceAll(/[()]/gu, " ");
	const rawTokens = cleaned.match(/(?:"[^"]*"|'[^']*'|[^\s"'`]+)+/gu) ?? [];
	return rawTokens
		.map((token) => expandHomeVars(token.replaceAll(/["']/gu, "")))
		.filter((token) => token.length > 0 && token !== "{" && token !== "}");
}

function normalizeCommandName(raw: string): string {
	const unescaped = raw.startsWith("\\") && !raw.startsWith("\\\\") ? raw.slice(1) : raw;
	const cleaned = unescaped.replaceAll("\\", "/").replace(/^\.\//u, "");
	const base = cleaned.slice(cleaned.lastIndexOf("/") + 1).toLowerCase();
	return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

function resolveBashCommand(tokens: readonly string[]): { cmd: string; cmdIdx: number } {
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx] ?? "";
		if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(tok)) {
			idx += 1;
			continue;
		}
		const name = normalizeCommandName(tok);
		if (!BASH_COMMAND_WRAPPERS.has(name)) return { cmd: name, cmdIdx: idx };
		idx += 1;
		const valFlags = WRAPPER_VALUE_FLAGS[name];
		while (idx < tokens.length) {
			const opt = tokens[idx] ?? "";
			if (opt === "--") {
				idx += 1;
				break;
			}
			if (!opt.startsWith("-")) break;
			idx += 1;
			if (valFlags?.has(opt.toLowerCase()) && idx < tokens.length) idx += 1;
		}
		if (name === "timeout" && idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/iu.test(tokens[idx] ?? "")) {
			idx += 1;
		}
	}
	return { cmd: "", cmdIdx: idx };
}

function checkSegmentCandidates(
	tokens: readonly string[],
	destructive: boolean,
	agentDir: string,
	currentBase: string,
): boolean {
	for (const token of tokens) {
		const eqIdx = token.indexOf("=");
		const baseCandidates = eqIdx > 0 && eqIdx < token.length - 1 ? [token, token.slice(eqIdx + 1)] : [token];
		for (const rawCandidate of baseCandidates) {
			const forms = rawCandidate.includes("\\")
				? [rawCandidate, rawCandidate.replaceAll(/\\([^\s])/gu, "$1")]
				: [rawCandidate];
			for (const candidate of forms) {
				if (!candidate || candidate.startsWith("-")) continue;
				if (isProtectedHarnessPath(candidate, agentDir, currentBase)) return true;
				if (destructive && isProtectedAncestorDir(candidate, agentDir, currentBase)) return true;
			}
		}
	}
	return false;
}

function isProtectedAncestorDir(rawPath: string, agentDir: string, base: string): boolean {
	let resolved: string | null;
	try {
		resolved = toolTargetPath(rawPath, base);
	} catch {
		return true;
	}
	if (!resolved) return false;
	const candidates = [resolved, canonicalizeTargetSync(resolved)].filter((item): item is string =>
		Boolean(item),
	);
	const agentDrone = resolve(agentDir, "drone");
	const agentDroneReal = canonicalizeTargetSync(agentDrone) ?? agentDrone;
	const agentReal = canonicalizeTargetSync(resolve(agentDir)) ?? resolve(agentDir);
	const protectedAncestors = new Set([
		normalizePosixLower(agentDrone),
		normalizePosixLower(agentDroneReal),
		normalizePosixLower(resolve(agentDir)),
		normalizePosixLower(agentReal),
	]);
	for (const candidate of candidates) {
		const norm = normalizePosixLower(candidate).replace(/\/+$/u, "");
		if (norm.endsWith("/.pi") || norm === ".pi" || protectedAncestors.has(norm)) return true;
	}
	return false;
}

export function isProtectedHarnessBashCommand(
	command: string,
	agentDir: string,
	base: string | undefined,
): boolean {
	const views = normalizeBashViews(command);
	if (BASH_PROTECTED_PATTERNS.some((pattern) => views.some((view) => pattern.test(view)))) {
		return true;
	}
	if (
		views.some(
			(view) =>
				/\boverride\.json\b/iu.test(view) && /(?:\bdrone\b|\bharness\b|\bui-overrides\b|\.pi\b)/iu.test(view),
		)
	) {
		return true;
	}
	const globalDirs = GLOBAL_PROTECTED_SUBDIRS.flatMap((subdir) => {
		const rawRoot = resolve(agentDir, "drone", subdir);
		const realRoot = canonicalizeTargetSync(rawRoot) ?? rawRoot;
		return [normalizePosixLower(rawRoot), normalizePosixLower(realRoot)];
	});
	if (globalDirs.some((dir) => views.some((view) => view.includes(dir)))) return true;

	let currentBase = base ?? process.cwd();
	for (const segment of splitBashSegments(command)) {
		const tokens = tokenizeBashSegment(segment);
		if (tokens.length === 0) continue;
		const { cmd, cmdIdx } = resolveBashCommand(tokens);
		if (cmd === "cd" || cmd === "pushd") {
			let argIdx = cmdIdx + 1;
			while (argIdx < tokens.length && (tokens[argIdx] ?? "").startsWith("-")) {
				const flag = tokens[argIdx];
				argIdx += 1;
				if (flag === "--") break;
			}
			const targetArg = tokens[argIdx];
			if (targetArg) {
				const nextDir = toolTargetPath(targetArg, currentBase);
				if (nextDir) {
					currentBase = nextDir;
					if (isProtectedHarnessPath(currentBase, agentDir, currentBase)) return true;
				}
			}
			continue;
		}
		if (checkSegmentCandidates(tokens, DESTRUCTIVE_BASH_COMMANDS.has(cmd), agentDir, currentBase)) {
			return true;
		}
	}
	return false;
}
