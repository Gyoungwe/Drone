import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { downloadSkillMarkdown } from "@drone/backend";
import type { SkillRepositoryAddInput, SkillUrlPreview } from "@drone/shared";

/** 本地来源不建临时目录，没有要清理的东西 */
const NO_CLEANUP = async (): Promise<void> => undefined;

/**
 * Acquire a Skill repository source as a scanned snapshot: a Git clone, a local directory, or one
 * https `SKILL.md` staged as `<name>/SKILL.md`. Only `SKILL.md` files are ever read or copied.
 */
const execFile = promisify(execFileCallback);
const MAX_SKILL_FILES = 500;
const MAX_SKILL_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_SKILL_BYTES = 80 * 1024 * 1024;
export const MAX_SOURCE_PATH_BYTES = 4096;

export interface SkillFile {
	path: string;
	hash: string;
	bytes: number;
}

export interface SourceSnapshot {
	root: string;
	files: SkillFile[];
	fingerprint: string;
	cleanup: () => Promise<void>;
}

export function validateGitSource(value: string): string {
	if (
		value.length > MAX_SOURCE_PATH_BYTES ||
		value.includes("\0") ||
		value.includes("\r") ||
		value.includes("\n")
	)
		throw new Error("Git URL is invalid");
	// Permit the standard SSH scp form as well as URL form, but never credentials.
	if (/^[\w.-]+@[\w.-]+:[^/\\\s].*$/u.test(value)) return value;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Git source must be an HTTPS or SSH URL");
	}
	if (!new Set(["https:", "ssh:", "git:"]).has(url.protocol) || url.username || url.password || url.hash)
		throw new Error("Git source must be an HTTPS or SSH URL without credentials");
	if (!url.hostname || url.pathname === "/") throw new Error("Git URL must include a repository path");
	return value;
}

async function realDirectory(path: string): Promise<string> {
	if (!isAbsolute(path) || path.length > MAX_SOURCE_PATH_BYTES)
		throw new Error("Local skill source must be an absolute directory");
	const resolved = await realpath(path).catch(() => {
		throw new Error("Local skill source does not exist");
	});
	const info = await stat(resolved);
	if (!info.isDirectory()) throw new Error("Local skill source must be a directory");
	return resolved;
}

export function isWithin(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function safeRelativePath(path: string): string | null {
	const normalized = path.replaceAll("\\", "/");
	const parts = normalized.split("/");
	if (!parts.length || parts.some((part) => !part || part === "." || part === ".." || part.includes(":")))
		return null;
	return parts.join("/");
}

export async function scanSkillFiles(root: string, subpath?: string): Promise<SkillFile[]> {
	const realRoot = await realpath(root);
	const base = await realpath(resolve(realRoot, subpath ?? ".")).catch(() => {
		throw new Error("Skill repository path does not exist");
	});
	if (!isWithin(realRoot, base)) throw new Error("Skill repository path escapes its root");
	const files: SkillFile[] = [];
	let totalBytes = 0;
	const visit = async (directory: string): Promise<void> => {
		const entries = await readdir(directory, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const full = join(directory, entry.name);
			if (entry.isDirectory()) {
				await visit(full);
				continue;
			}
			if (!entry.isFile() || entry.name !== "SKILL.md") continue;
			const real = await realpath(full);
			if (!isWithin(realRoot, real)) throw new Error("Skill file escapes repository root");
			const info = await stat(real);
			if (info.size > MAX_SKILL_FILE_BYTES || totalBytes + info.size > MAX_TOTAL_SKILL_BYTES)
				throw new Error("Skill repository exceeds the file size limit");
			const relativePath = safeRelativePath(relative(realRoot, real));
			if (!relativePath) throw new Error("Skill file path is invalid");
			const bytes = await readFile(real);
			files.push({
				path: relativePath,
				hash: createHash("sha256").update(bytes).digest("hex"),
				bytes: info.size,
			});
			totalBytes += info.size;
			if (files.length > MAX_SKILL_FILES)
				throw new Error("Skill repository contains too many SKILL.md files");
		}
	};
	await visit(base);
	if (!files.length) throw new Error("Skill repository contains no SKILL.md files");
	return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function fingerprint(files: readonly SkillFile[]): string {
	return createHash("sha256")
		.update(files.map((file) => `${file.path}\0${file.hash}`).join("\n"))
		.digest("hex");
}

async function cloneGit(input: SkillRepositoryAddInput, destination: string): Promise<void> {
	const args = ["clone", "--depth", "1", "--single-branch", "--no-tags"];
	if (input.ref) args.push("--branch", input.ref);
	args.push("--", input.source, destination);
	try {
		await execFile("git", args, {
			timeout: 120_000,
			maxBuffer: 2 * 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Git source could not be fetched: ${message.slice(0, 500)}`);
	}
}

/** Canonical temp root: copy checks compare realpaths, and macOS tmpdir() sits behind /var -> /private/var. */
async function realTemporary(prefix: string): Promise<string> {
	return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

export async function sourceSnapshot(input: SkillRepositoryAddInput): Promise<SourceSnapshot> {
	if (input.kind === "url") return urlSnapshot(input);
	if (input.kind === "local") {
		const root = await realDirectory(input.source);
		const files = await scanSkillFiles(root, input.subpath);
		return { root, files, fingerprint: fingerprint(files), cleanup: NO_CLEANUP };
	}
	const temporary = await realTemporary("drone-skill-repository-");
	try {
		await cloneGit(input, temporary);
		const files = await scanSkillFiles(temporary, input.subpath);
		return {
			root: temporary,
			files,
			fingerprint: fingerprint(files),
			cleanup: async () => rm(temporary, { recursive: true, force: true }),
		};
	} catch (error) {
		await rm(temporary, { recursive: true, force: true });
		throw error;
	}
}

/** `url` sources are one confirmed file: no ref/subpath, and the previewed SHA-256 is required. */
export function validateUrlSource(input: SkillRepositoryAddInput): string {
	if (input.ref !== undefined || input.subpath !== undefined)
		throw new Error("A SKILL.md URL source has no ref or subpath");
	if (typeof input.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(input.sha256))
		throw new Error("Preview the SKILL.md URL first; its SHA-256 is required to add it");
	return input.sha256;
}

/** Read-only preview of a single SKILL.md URL for the user to confirm before adding it. */
export async function previewSkillUrl(url: string): Promise<SkillUrlPreview> {
	const download = await downloadSkillMarkdown(url);
	const { finalUrl, sha256, name, description } = download;
	return { url: download.url, finalUrl, sha256, bytes: download.bytes.length, name, description };
}

async function urlSnapshot(input: SkillRepositoryAddInput): Promise<SourceSnapshot> {
	const download = await downloadSkillMarkdown(input.source);
	if (input.sha256 !== undefined && download.sha256 !== input.sha256)
		throw new Error("SKILL.md changed since it was previewed; preview it again before adding");
	const temporary = await realTemporary("drone-skill-url-");
	try {
		await mkdir(join(temporary, download.name));
		await writeFile(join(temporary, download.name, "SKILL.md"), download.bytes, { flag: "wx" });
		const files = await scanSkillFiles(temporary);
		return {
			root: temporary,
			files,
			fingerprint: fingerprint(files),
			cleanup: async () => rm(temporary, { recursive: true, force: true }),
		};
	} catch (error) {
		await rm(temporary, { recursive: true, force: true });
		throw error;
	}
}
