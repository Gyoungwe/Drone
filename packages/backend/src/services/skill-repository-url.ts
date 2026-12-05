import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { RESEARCH_SKILL_SOURCES, researchSkillProfile } from "@drone/shared";

export interface ResolvedSkillRepository {
	repository: string;
	path?: string;
}

export interface SkillRepositoryInput {
	name: string;
	filePath: string;
	source: string;
}

export interface SkillRepositoryResolveOptions {
	homeDir?: string;
	agentDir?: string;
}

interface SkillLockEntry {
	source?: string;
	sourceUrl?: string;
	skillPath?: string;
}

interface StoredSkillRepoEntry {
	name?: string;
	source?: string;
	installRoot?: string;
}

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SCP_GIT_RE = /^(?:[A-Za-z0-9_.-]+@)([A-Za-z0-9.-]+):([^#\s?]+)$/u;
const MAX_ANCESTOR_LEVELS = 6;
const FRONTMATTER_READ_BYTES = 4096;

function hasAsciiControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** Normalize a Git remote, GitHub shorthand, or HTTP(S) URL into a safe browser URL. */
export function normalizeRepositoryUrl(raw: string, allowShorthand = false): string | undefined {
	if (hasAsciiControlChars(raw)) return undefined;
	const text = raw.trim().replace(/^git\+/u, "");
	if (!text) return undefined;
	if (/^github:/iu.test(text)) {
		const slug = text
			.slice(7)
			.replace(/\.git$/u, "")
			.replaceAll(/^\/+|\/+$/gu, "");
		return OWNER_REPO_RE.test(slug) ? `https://github.com/${slug}` : undefined;
	}
	const scp = text.match(SCP_GIT_RE);
	if (scp?.[1] && scp[2]) {
		return normalizeHttpUrl(
			`https://${scp[1]}/${scp[2].replace(/\.git$/u, "").replaceAll(/^\/+|\/+$/gu, "")}`,
		);
	}
	if (/^ssh:\/\//iu.test(text)) {
		if (!URL.canParse(text)) return undefined;
		const parsed = new URL(text);
		const path = parsed.pathname.replace(/\.git$/u, "").replaceAll(/^\/+|\/+$/gu, "");
		return parsed.hostname && path ? normalizeHttpUrl(`https://${parsed.hostname}/${path}`) : undefined;
	}
	if (allowShorthand && OWNER_REPO_RE.test(text.replace(/\.git$/u, ""))) {
		return `https://github.com/${text.replace(/\.git$/u, "")}`;
	}
	return normalizeHttpUrl(text);
}

function normalizeHttpUrl(raw: string): string | undefined {
	if (hasAsciiControlChars(raw) || !URL.canParse(raw)) return undefined;
	const parsed = new URL(raw);
	if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) return undefined;
	const cleanPath = parsed.pathname.replace(/\/+$/u, "").replace(/\.git$/u, "");
	return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

function readJsonFile(path: string): unknown {
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

function loadSkillLock(homeDir: string): Record<string, SkillLockEntry> {
	const parsed = readJsonFile(join(homeDir, ".agents", ".skill-lock.json"));
	if (!parsed || typeof parsed !== "object") return {};
	const skills = (parsed as { skills?: unknown }).skills;
	return skills && typeof skills === "object" ? (skills as Record<string, SkillLockEntry>) : {};
}

function loadCustomSkillRepos(agentDir: string): StoredSkillRepoEntry[] {
	const parsed = readJsonFile(join(agentDir, "drone", "skill-repositories.json"));
	if (Array.isArray(parsed)) return parsed as StoredSkillRepoEntry[];
	if (parsed && typeof parsed === "object") {
		const list = (parsed as { repositories?: unknown }).repositories;
		if (Array.isArray(list)) return list as StoredSkillRepoEntry[];
	}
	return [];
}

function resolveFromOfficialPacks(name: string, filePath: string): ResolvedSkillRepository | undefined {
	const normalizedPath = filePath.replaceAll("\\", "/");
	const profile = researchSkillProfile(name);
	const sourceEntry = profile
		? RESEARCH_SKILL_SOURCES.find((entry) => entry.id === profile.source)
		: RESEARCH_SKILL_SOURCES.find((entry) =>
				entry.skills.some(
					(skill) =>
						normalizedPath.endsWith(`/${skill.path}`) ||
						normalizedPath.endsWith(`/skills/${skill.name}/SKILL.md`),
				),
			);
	if (!sourceEntry) return undefined;
	const locked = profile ?? sourceEntry.skills.find((skill) => normalizedPath.endsWith(`/${skill.path}`));
	return {
		repository: `https://github.com/${sourceEntry.repository}`,
		...(locked?.path ? { path: locked.path } : {}),
	};
}

function resolveFromSkillLock(
	name: string,
	lock: Record<string, SkillLockEntry>,
): ResolvedSkillRepository | undefined {
	const entry = Object.hasOwn(lock, name) ? lock[name] : undefined;
	if (!entry || typeof entry !== "object") return undefined;
	const repository =
		(typeof entry.sourceUrl === "string" ? normalizeRepositoryUrl(entry.sourceUrl) : undefined) ??
		(typeof entry.source === "string" ? normalizeRepositoryUrl(entry.source, true) : undefined);
	if (!repository) return undefined;
	const relPath = typeof entry.skillPath === "string" ? entry.skillPath.replace(/^\/+/u, "") : undefined;
	return { repository, ...(relPath ? { path: relPath } : {}) };
}

function isWithinDir(filePath: string, rootDir: string): boolean {
	const rel = relative(resolve(rootDir), resolve(filePath));
	return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep);
}

function resolveFromCustomRepos(
	input: SkillRepositoryInput,
	repos: readonly StoredSkillRepoEntry[],
): ResolvedSkillRepository | undefined {
	const resolvedFile = isAbsolute(input.filePath) ? resolve(input.filePath) : undefined;
	for (const repo of repos) {
		const sourceUrl = typeof repo.source === "string" ? normalizeRepositoryUrl(repo.source, true) : undefined;
		if (!sourceUrl) continue;
		if (resolvedFile && typeof repo.installRoot === "string" && isWithinDir(resolvedFile, repo.installRoot)) {
			const rel = relative(resolve(repo.installRoot), resolvedFile).replaceAll("\\", "/");
			return { repository: sourceUrl, ...(rel ? { path: rel } : {}) };
		}
		if (repo.name === input.name) return { repository: sourceUrl };
	}
	const fromSource = normalizeRepositoryUrl(input.source);
	return fromSource ? { repository: fromSource } : undefined;
}

function parseGitOriginUrl(gitConfigPath: string): string | undefined {
	if (!existsSync(gitConfigPath)) return undefined;
	try {
		const content = readFileSync(gitConfigPath, "utf8");
		let inOrigin = false;
		for (const rawLine of content.split(/\r?\n/u)) {
			const line = rawLine.trim();
			if (line.startsWith("[")) {
				inOrigin = /^\[remote\s+"origin"\]$/u.test(line);
				continue;
			}
			if (!inOrigin) continue;
			const match = line.match(/^url\s*=\s*(.+)$/u);
			if (match?.[1]) return normalizeRepositoryUrl(match[1]);
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function resolveFromAncestors(filePath: string, homeDir: string): ResolvedSkillRepository | undefined {
	if (!isAbsolute(filePath)) return undefined;
	const resolvedHome = resolve(homeDir);
	let current = resolve(dirname(filePath));
	for (let i = 0; i < MAX_ANCESTOR_LEVELS; i++) {
		if (current === resolvedHome) break;
		const pkg = readJsonFile(join(current, "package.json")) as
			| { repository?: string | { url?: string }; homepage?: string }
			| undefined;
		if (pkg) {
			const rawRepo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
			const repoUrl =
				(rawRepo ? normalizeRepositoryUrl(rawRepo) : undefined) ??
				(typeof pkg.homepage === "string" ? normalizeHttpUrl(pkg.homepage) : undefined);
			if (repoUrl) return { repository: repoUrl };
		}
		const gitOrigin = parseGitOriginUrl(join(current, ".git", "config"));
		if (gitOrigin) return { repository: gitOrigin };
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return undefined;
}

function resolveFromFrontmatter(filePath: string): ResolvedSkillRepository | undefined {
	if (!isAbsolute(filePath) || !existsSync(filePath)) return undefined;
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const buf = Buffer.alloc(FRONTMATTER_READ_BYTES);
		const bytes = readSync(fd, buf, 0, FRONTMATTER_READ_BYTES, 0);
		const head = buf.subarray(0, bytes).toString("utf8");
		const match = head.match(/^---\r?\n([\s\S]*?)\r?\n---/u);
		if (!match?.[1]) return undefined;
		let homepage: string | undefined;
		for (const line of match[1].split(/\r?\n/u)) {
			const field = line.match(/^(repository|homepage)\s*:\s*(.+)$/u);
			if (!field?.[2]) continue;
			const value = field[2].trim().replaceAll(/^["']|["']$/gu, "");
			const normalized = normalizeHttpUrl(value);
			if (!normalized) continue;
			if (field[1] === "repository") return { repository: normalized };
			homepage ??= normalized;
		}
		return homepage ? { repository: homepage } : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Create a per-call skill repository resolver that caches lock/registry reads once. */
export function createSkillRepositoryResolver(
	options?: SkillRepositoryResolveOptions,
): (input: SkillRepositoryInput) => ResolvedSkillRepository | undefined {
	const homeDir = options?.homeDir ?? homedir();
	const agentDir = options?.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homeDir, ".pi", "agent");
	const skillLock = loadSkillLock(homeDir);
	const customRepos = loadCustomSkillRepos(agentDir);
	return (input) =>
		resolveFromOfficialPacks(input.name, input.filePath) ??
		resolveFromSkillLock(input.name, skillLock) ??
		resolveFromCustomRepos(input, customRepos) ??
		resolveFromAncestors(input.filePath, homeDir) ??
		resolveFromFrontmatter(input.filePath);
}

export function resolveSkillRepository(
	input: SkillRepositoryInput,
	options?: SkillRepositoryResolveOptions,
): ResolvedSkillRepository | undefined {
	return createSkillRepositoryResolver(options)(input);
}
