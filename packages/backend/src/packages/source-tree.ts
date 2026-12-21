import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { stripBom } from "@gyoungwe/drone-contracts";

/**
 * File-system half of the git / local Pi package installer: fetch a pinned git snapshot, copy a
 * source tree with caps and confined symlinks, and hash the copy. Nothing here runs package code.
 */
const execFile = promisify(execFileCallback);
const MAX_SOURCE_FILES = 20_000;
const MAX_SOURCE_BYTES = 256 * 1024 * 1024;
const GIT_TIMEOUT_MS = 120_000;
const SINGLE_FILE_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".mts"]);

export interface TreeStats {
	files: number;
	bytes: number;
}

function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

const PI_RESOURCE_FIELDS = ["extensions", "skills", "prompts", "themes"] as const;

/**
 * One Pi manifest entry, resolved from its package.json folder `base`, must stay inside `root`. Pi
 * expands `*` / `?` entries with fs.globSync, whose brace alternatives can name `..` or absolute paths.
 */
function assertContainedPiEntry(root: string, base: string, field: string, entry: string): void {
	if (entry.includes("\0") || isAbsolute(entry) || /^[A-Za-z]:[\\/]/u.test(entry))
		throw new Error(`package.json pi.${field} entry must stay inside the package: ${entry}`);
	if (/[{}]/u.test(entry))
		throw new Error(`package.json pi.${field} entry must not use brace patterns: ${entry}`);
	if (!inside(root, resolve(base, entry)))
		throw new Error(`package.json pi.${field} entry escapes the package: ${entry}`);
}

function piFieldsOf(text: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(stripBom(text));
		const pi = parsed && typeof parsed === "object" ? (parsed as { pi?: unknown }).pi : undefined;
		return pi && typeof pi === "object" && !Array.isArray(pi) ? (pi as Record<string, unknown>) : undefined;
	} catch {
		// Pi ignores a package.json it cannot parse, so it names no resources.
		return undefined;
	}
}

/** Every package.json in a staged tree (Pi also reads the ones inside extension folders) keeps its pi entries in `root`. */
export async function assertPiManifestsContained(root: string): Promise<void> {
	const entries = await readdir(root, { recursive: true, withFileTypes: true });
	for (const entry of entries) {
		if (entry.name !== "package.json" || !entry.isFile()) continue;
		const file = join(entry.parentPath, entry.name);
		const pi = piFieldsOf(await readFile(file, "utf8"));
		for (const field of PI_RESOURCE_FIELDS) {
			const list = pi?.[field];
			if (!Array.isArray(list)) continue;
			for (const item of list)
				if (typeof item === "string") assertContainedPiEntry(root, dirname(file), field, item);
		}
	}
}

/** https / ssh (URL or scp form) without credentials; never an option-looking or local URL. */
export function validateGitUrl(value: string): string {
	const url = value.trim();
	if (!url || url.length > 4096 || url.startsWith("-") || /[\s\0]/u.test(url))
		throw new Error("Git URL is invalid");
	if (/^[\w.-]+@[\w.-]+:[^/\\\s-][^\s]*$/u.test(url)) return url;
	const parsed = URL.parse(url);
	if (!parsed || !["https:", "ssh:"].includes(parsed.protocol) || parsed.password || parsed.hash)
		throw new Error("Git source must be an https or ssh URL without credentials");
	if (parsed.protocol === "https:" && parsed.username)
		throw new Error("Git source must be an https or ssh URL without credentials");
	if (!parsed.hostname || parsed.pathname === "/") throw new Error("Git URL must include a repository path");
	return url;
}

export function validateGitRef(ref: string | undefined): string | undefined {
	if (ref === undefined) return undefined;
	if (!/^[A-Za-z0-9._/-]{1,256}$/u.test(ref) || ref.startsWith("-") || ref.includes(".."))
		throw new Error("Git ref is invalid");
	return ref;
}

async function git(args: string[], cwd?: string): Promise<string> {
	try {
		const { stdout } = await execFile("git", args, {
			cwd,
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: 4 * 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		return stdout.trim();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Git source could not be fetched: ${message.slice(0, 500)}`);
	}
}

/** Fetch exactly one commit (branch, tag, SHA or HEAD) into `directory`; returns the commit SHA. */
export async function fetchGitSnapshot(
	url: string,
	ref: string | undefined,
	directory: string,
): Promise<string> {
	const isRemote = /^(?:https?:|ssh:|[\w.-]+@[\w.-]+:)/u.test(url);
	const safeConfig = [
		"-c",
		"protocol.ext.allow=never",
		"-c",
		"submodule.recurse=false",
		"-c",
		"core.hooksPath=/dev/null",
		...(isRemote ? ["-c", "protocol.file.allow=never"] : []),
	];
	await git([...safeConfig, "init", "--quiet", directory]);
	await git(
		[...safeConfig, "fetch", "--quiet", "--depth", "1", "--no-tags", "--", url, ref ?? "HEAD"],
		directory,
	);
	await git(
		[...safeConfig, "-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"],
		directory,
	);
	const commit = await git(["rev-parse", "HEAD"], directory);
	if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error("Git source did not resolve to a commit");
	return commit;
}

async function copyEntry(root: string, from: string, to: string, stats: TreeStats): Promise<void> {
	const info = await lstat(from);
	if (info.isSymbolicLink()) {
		const target = await realpath(from);
		if (!inside(root, target)) throw new Error(`Symlink escapes the package: ${relative(root, from)}`);
		if (!(await stat(target)).isFile())
			throw new Error(`Directory symlinks are not supported: ${relative(root, from)}`);
		return copyFileCounted(target, to, stats);
	}
	if (info.isDirectory()) return copyDirectory(root, from, to, stats);
	if (!info.isFile()) throw new Error(`Unsupported file type: ${relative(root, from)}`);
	return copyFileCounted(from, to, stats);
}

async function copyFileCounted(from: string, to: string, stats: TreeStats): Promise<void> {
	const { size } = await stat(from);
	stats.files += 1;
	stats.bytes += size;
	if (stats.files > MAX_SOURCE_FILES) throw new Error(`Package has more than ${MAX_SOURCE_FILES} files`);
	if (stats.bytes > MAX_SOURCE_BYTES) throw new Error(`Package is larger than ${MAX_SOURCE_BYTES} bytes`);
	await copyFile(from, to);
}

async function copyDirectory(root: string, from: string, to: string, stats: TreeStats): Promise<void> {
	await mkdir(to, { recursive: true });
	for (const entry of await readdir(from)) {
		if (entry === ".git") continue;
		await copyEntry(root, join(from, entry), join(to, entry), stats);
	}
}

/** Copy a package directory into `target` (symlinks dereferenced only inside the source). */
export async function copySourceTree(source: string, target: string): Promise<TreeStats> {
	const root = await realpath(source);
	const stats: TreeStats = { files: 0, bytes: 0 };
	await copyDirectory(root, root, target, stats);
	return stats;
}

/** Wrap a single extension file as a minimal Pi package so it gets its own confined package root. */
export async function copySingleFile(file: string, target: string): Promise<TreeStats> {
	const name = basename(file);
	const extension = extname(name);
	if (!SINGLE_FILE_EXTENSIONS.has(extension))
		throw new Error("A local extension file must be .ts, .js, .mjs or .mts");
	const slug = name
		.slice(0, -extension.length)
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/gu, "-")
		.replaceAll(/^-|-$/gu, "");
	const stats: TreeStats = { files: 0, bytes: 0 };
	await mkdir(target, { recursive: true });
	await copyFileCounted(await realpath(file), join(target, name), stats);
	const manifest = {
		name: `local-${slug || "extension"}`,
		version: "0.0.0",
		private: true,
		pi: { extensions: [`./${name}`] },
	};
	await writeFile(join(target, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
	return stats;
}

async function hashDirectory(
	root: string,
	directory: string,
	skip: ReadonlySet<string>,
	hash: ReturnType<typeof createHash>,
) {
	const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	for (const entry of entries) {
		const path = join(directory, entry.name);
		const rel = relative(root, path);
		if (entry.name === ".git" || skip.has(rel)) continue;
		if (entry.isDirectory()) await hashDirectory(root, path, skip, hash);
		else if (entry.isFile()) {
			const bytes = await readFile(path);
			hash.update(`${rel.split(sep).join("/")}\0${bytes.length}\0`).update(bytes);
		} else throw new Error(`Unexpected entry in staged package: ${rel}`);
	}
}

/** SHA-256 over sorted relative paths and bytes; `skip` lists root-relative paths to leave out. */
export async function hashTree(root: string, skip: readonly string[] = []): Promise<string> {
	const hash = createHash("sha256");
	await hashDirectory(root, root, new Set(skip), hash);
	return hash.digest("hex");
}
