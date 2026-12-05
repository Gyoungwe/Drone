import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { UpdateInstalledSkillInput, UpdateInstalledSkillResult } from "@drone/shared";
import { isWithin } from "./skill-repository-sources";
import { extractSafeTarGz } from "./skill-tar-extract";

const MAX_BYTES = 30 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_ARCHIVE_HOSTS = new Set([
	"codeload.github.com",
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
]);
const SEG_RE = /^[A-Za-z0-9_.-]+$/u;
const REF_RE = /^[A-Za-z0-9._/-]+$/u;
const hasCtrl = (s: string) => [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
const isChild = (root: string, target: string) =>
	resolve(root) !== resolve(target) && isWithin(resolve(root), resolve(target));

export interface SkillUpdaterDeps {
	homeDir?: string;
	agentDir?: string;
	fetchImpl?: typeof fetch;
}

interface ParsedGitHubRepo {
	owner: string;
	repo: string;
	ref: string;
	subpath?: string;
	repository: string;
}

export function parseGitHubSkillRepoUrl(rawUrl: string): ParsedGitHubRepo {
	if (!rawUrl || rawUrl.length > 4096 || hasCtrl(rawUrl) || !URL.canParse(rawUrl))
		throw new Error("Invalid GitHub repository URL");
	const trimmed = rawUrl.trim();
	if (/(?:^|\/)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|$)/iu.test(trimmed))
		throw new Error("GitHub skill subpath is invalid");
	const url = new URL(trimmed);
	if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com")
		throw new Error("Only https://github.com/<owner>/<repo> URLs are supported for skill updates");
	if (url.username || url.password || url.search || url.hash)
		throw new Error("GitHub repository URL must not include credentials, query strings, or fragments");
	const segs = url.pathname.split("/").filter(Boolean);
	const [owner = "", rawRepo = ""] = segs;
	const repo = rawRepo.replace(/\.git$/u, "");
	const badName = (s: string) => !SEG_RE.test(s) || s === "." || s === "..";
	if (segs.length < 2 || badName(owner) || badName(repo))
		throw new Error("GitHub owner or repository name is invalid");
	let ref = "HEAD";
	let subpath: string | undefined;
	if (segs[2] === "tree" && segs.length >= 4) {
		try {
			ref = decodeURIComponent(segs[3] ?? "");
		} catch {
			throw new Error("GitHub ref is invalid");
		}
		if (!REF_RE.test(ref) || ref.includes("..")) throw new Error("GitHub ref is invalid");
		if (segs.length > 4) {
			let parts: string[];
			try {
				parts = segs.slice(4).map((p) => decodeURIComponent(p));
			} catch {
				throw new Error("GitHub skill subpath is invalid");
			}
			if (parts.some((p) => !p || p === "." || p === ".." || /[\\/]/u.test(p) || hasCtrl(p)))
				throw new Error("GitHub skill subpath is invalid");
			subpath = parts.join("/");
		}
	}
	return {
		owner,
		repo,
		ref,
		...(subpath ? { subpath } : {}),
		repository: `https://github.com/${owner}/${repo}`,
	};
}

function hasGitAncestor(dirPath: string, homeDir: string): boolean {
	const stop = resolve(homeDir);
	let cur = resolve(dirPath);
	for (let i = 0; i < 12 && cur !== stop; i += 1) {
		if (existsSync(join(cur, ".git"))) return true;
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return false;
}

async function resolveSafeTargetDir(skillPath: string, homeDir: string, agentDir: string): Promise<string> {
	if (!skillPath || skillPath.length > 4096 || hasCtrl(skillPath) || !isAbsolute(skillPath))
		throw new Error("Skill path must be a valid absolute path");
	const abs = resolve(skillPath);
	const cand = basename(abs).toLowerCase() === "skill.md" ? dirname(abs) : abs;
	const roots = [resolve(homeDir, ".agents", "skills"), resolve(agentDir, "skills")];
	if (!roots.some((r) => isChild(r, cand)))
		throw new Error("Skill directory is outside allowed user skill directories");
	const realTarget = await fsp.realpath(cand).catch(() => {
		throw new Error("Installed skill directory does not exist");
	});
	const realHome = await fsp.realpath(homeDir).catch(() => resolve(homeDir));
	if (hasGitAncestor(cand, homeDir) || hasGitAncestor(realTarget, realHome))
		throw new Error("该技能链接自本地 Git 工作区，请在原仓库拉取");
	const realRoots = await Promise.all(roots.map((r) => fsp.realpath(r).catch(() => r)));
	if (!realRoots.some((r) => isChild(r, realTarget)))
		throw new Error("Skill realpath escapes allowed user skill directories");
	if (!(await fsp.lstat(realTarget)).isDirectory()) throw new Error("Skill target must be a directory");
	return realTarget;
}

async function fetchArchiveWithSafeRedirects(initialUrl: string, fetchImpl: typeof fetch): Promise<Response> {
	let currentUrl = initialUrl;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		const res = await fetchImpl(currentUrl, {
			signal: AbortSignal.timeout(15_000),
			redirect: "manual",
		});
		if (!REDIRECT_STATUSES.has(res.status)) return res;
		const location = res.headers.get("location")?.trim();
		if (!location) throw new Error("Skill archive redirect missing Location header");
		let nextUrl: URL;
		try {
			nextUrl = new URL(location, currentUrl);
		} catch {
			throw new Error("Skill archive redirect URL is invalid");
		}
		if (nextUrl.protocol !== "https:" || !ALLOWED_ARCHIVE_HOSTS.has(nextUrl.hostname.toLowerCase())) {
			throw new Error("Skill archive redirect to untrusted host refused");
		}
		currentUrl = nextUrl.toString();
	}
	throw new Error("Skill archive exceeded maximum redirects");
}

async function downloadTarball(parsed: ParsedGitHubRepo, outPath: string, fetchImpl: typeof fetch) {
	const ref = parsed.ref === "HEAD" ? "HEAD" : encodeURIComponent(parsed.ref);
	const initialUrl = `https://codeload.github.com/${parsed.owner}/${parsed.repo}/tar.gz/${ref}`;
	const res = await fetchArchiveWithSafeRedirects(initialUrl, fetchImpl);
	if (!res.ok) throw new Error(`Failed to download skill archive (HTTP ${res.status})`);
	if (Number(res.headers.get("content-length") ?? "0") > MAX_BYTES)
		throw new Error("Skill archive exceeds 30MB size limit");
	let payload: Buffer;
	if (res.body) {
		const chunks: Buffer[] = [];
		let bytes = 0;
		for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
			bytes += chunk.byteLength;
			if (bytes > MAX_BYTES) throw new Error("Skill archive exceeds 30MB size limit");
			chunks.push(Buffer.from(chunk));
		}
		payload = Buffer.concat(chunks);
	} else {
		payload = Buffer.from(await res.arrayBuffer());
		if (payload.byteLength > MAX_BYTES) throw new Error("Skill archive exceeds 30MB size limit");
	}
	await fsp.writeFile(outPath, payload);
}

async function collectFiles(dir: string): Promise<string[]> {
	const files: string[] = [];
	let bytes = 0;
	const walk = async (cur: string): Promise<void> => {
		for (const entry of await fsp.readdir(cur)) {
			if (entry.startsWith(".")) continue;
			const full = join(cur, entry);
			const info = await fsp.lstat(full);
			if (info.isSymbolicLink()) throw new Error("Skill archive contains disallowed symbolic links");
			if (info.isDirectory()) await walk(full);
			else if (info.isFile()) {
				bytes += info.size;
				if (bytes > MAX_BYTES || files.length >= 200) throw new Error("Skill directory exceeds limits");
				files.push(relative(dir, full));
			}
		}
	};
	await walk(dir);
	if (!files.some((f) => f.toLowerCase() === "skill.md"))
		throw new Error("Upstream skill directory does not contain SKILL.md");
	return files.sort();
}

async function readOrTouchLock(homeDir: string, keys: readonly string[], touch = false) {
	const lockPath = join(homeDir, ".agents", ".skill-lock.json");
	if (!existsSync(lockPath)) return undefined;
	try {
		const data = JSON.parse(await fsp.readFile(lockPath, "utf8")) as {
			skills?: Record<string, Record<string, unknown>>;
		};
		if (!data?.skills || typeof data.skills !== "object") return undefined;
		let found: string | undefined;
		let touched = false;
		const now = new Date().toISOString();
		for (const k of keys) {
			const e = Object.hasOwn(data.skills, k) ? data.skills[k] : undefined;
			if (!e || typeof e !== "object") continue;
			if (!found && typeof e.skillPath === "string" && e.skillPath.trim()) found = e.skillPath.trim();
			if (touch) {
				e.updatedAt = now;
				touched = true;
			}
		}
		if (touch && touched) {
			const tmp = `${lockPath}.${randomUUID().slice(0, 8)}.tmp`;
			await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
			await fsp.rename(tmp, lockPath);
		}
		return found;
	} catch {
		return undefined;
	}
}

async function locateSourceDir(extractRoot: string, name: string, subpath?: string, lockPath?: string) {
	const top = (await fsp.readdir(extractRoot)).filter((e) => !e.startsWith("."));
	const topDir = top[0];
	if (top.length !== 1 || !topDir) throw new Error("Unexpected GitHub archive root layout");
	const root = join(extractRoot, topDir);
	const lockDir = lockPath
		?.replaceAll("\\", "/")
		.replace(/^\/+/u, "")
		.replace(/(?:^|\/)SKILL\.md$/iu, "");
	const list = [
		...(subpath ? [resolve(root, subpath)] : []),
		...(lockDir && lockDir !== "." ? [resolve(root, lockDir)] : []),
		resolve(root, "skills", name),
		resolve(root, name),
		root,
	];
	const hit = list.find((c) => (c === root || isChild(root, c)) && existsSync(join(c, "SKILL.md")));
	if (!hit) throw new Error(`Could not locate skill "${name}" (SKILL.md) in upstream archive`);
	return hit;
}

async function atomicReplace(sourceDir: string, files: readonly string[], targetDir: string) {
	const parent = dirname(targetDir);
	const tag = `${basename(targetDir)}-${randomUUID().slice(0, 8)}`;
	const stage = join(parent, `.update-stage-${tag}`);
	const backup = join(parent, `.update-backup-${tag}`);
	await fsp.mkdir(stage, { recursive: true });
	try {
		for (const rel of files) {
			await fsp.mkdir(dirname(join(stage, rel)), { recursive: true });
			await fsp.copyFile(join(sourceDir, rel), join(stage, rel));
		}
		await fsp.rename(targetDir, backup);
		await fsp.rename(stage, targetDir).catch(async (err) => {
			await fsp.rename(backup, targetDir).catch(() => undefined);
			throw err;
		});
		await fsp.rm(backup, { recursive: true, force: true }).catch(() => undefined);
	} catch (error) {
		await fsp.rm(stage, { recursive: true, force: true }).catch(() => undefined);
		throw error;
	}
}

export async function updateInstalledSkill(
	input: UpdateInstalledSkillInput,
	deps?: SkillUpdaterDeps,
): Promise<UpdateInstalledSkillResult> {
	const homeDir = deps?.homeDir ?? homedir();
	const agentDir =
		deps?.agentDir ??
		(deps?.homeDir
			? join(homeDir, ".pi", "agent")
			: (process.env.PI_CODING_AGENT_DIR ?? join(homeDir, ".pi", "agent")));
	const parsed = parseGitHubSkillRepoUrl(input.repoUrl);
	const targetDir = await resolveSafeTargetDir(input.skillPath, homeDir, agentDir);
	const workDir = await fsp.mkdtemp(join(tmpdir(), "drone-skill-update-"));
	try {
		const tarball = join(workDir, "archive.tar.gz");
		const extractDir = join(workDir, "extract");
		await fsp.mkdir(extractDir, { recursive: true });
		await downloadTarball(parsed, tarball, deps?.fetchImpl ?? fetch);
		await extractSafeTarGz(tarball, extractDir, { maxExtractedBytes: MAX_BYTES });
		const keys = [...new Set([input.name, basename(targetDir)])];
		const sourceDir = await locateSourceDir(
			extractDir,
			input.name,
			parsed.subpath,
			await readOrTouchLock(homeDir, keys),
		);
		const files = await collectFiles(sourceDir);
		await atomicReplace(sourceDir, files, targetDir);
		await readOrTouchLock(homeDir, keys, true);
		return { name: input.name, repository: parsed.repository, updatedFiles: files.length };
	} finally {
		await fsp.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
	}
}
