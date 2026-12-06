import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
	userDataDir?: string;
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
const MAX_ANCESTOR_LEVELS = 8;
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

function safeRealpath(filePath: string): string | undefined {
	if (!isAbsolute(filePath)) return undefined;
	try {
		return realpathSync(filePath);
	} catch {
		return undefined;
	}
}

function candidatePaths(filePath: string): string[] {
	if (!isAbsolute(filePath)) return [];
	const resolved = resolve(filePath);
	const real = safeRealpath(resolved);
	return real && real !== resolved ? [resolved, real] : [resolved];
}

function loadSkillLock(homeDir: string): Record<string, SkillLockEntry> {
	const parsed = readJsonFile(join(homeDir, ".agents", ".skill-lock.json"));
	if (!parsed || typeof parsed !== "object") return {};
	const skills = (parsed as { skills?: unknown }).skills;
	return skills && typeof skills === "object" ? (skills as Record<string, SkillLockEntry>) : {};
}

function parseRepoList(parsed: unknown): StoredSkillRepoEntry[] {
	if (Array.isArray(parsed)) return parsed as StoredSkillRepoEntry[];
	if (parsed && typeof parsed === "object") {
		const list = (parsed as { repositories?: unknown }).repositories;
		if (Array.isArray(list)) return list as StoredSkillRepoEntry[];
	}
	return [];
}

function defaultUserDataDirs(homeDir: string): string[] {
	const dirs: string[] = [];
	if (process.env.DRONE_USER_DATA_DIR) dirs.push(process.env.DRONE_USER_DATA_DIR);
	if (process.platform === "darwin") {
		dirs.push(join(homeDir, "Library", "Application Support", "Drone"));
		dirs.push(join(homeDir, "Library", "Application Support", "drone"));
	} else if (process.platform === "win32" && process.env.APPDATA) {
		dirs.push(join(process.env.APPDATA, "Drone"));
	} else {
		dirs.push(join(homeDir, ".config", "Drone"));
	}
	return dirs;
}

function loadCustomSkillRepos(
	agentDir: string,
	homeDir: string,
	userDataDir?: string,
): StoredSkillRepoEntry[] {
	const paths = [
		join(agentDir, "drone", "skill-repositories.json"),
		...(userDataDir
			? [join(userDataDir, "research-skills", "repositories.json")]
			: defaultUserDataDirs(homeDir).map((dir) => join(dir, "research-skills", "repositories.json"))),
	];
	const repos: StoredSkillRepoEntry[] = [];
	for (const filePath of paths) {
		repos.push(...parseRepoList(readJsonFile(filePath)));
	}
	return repos;
}

function resolveFromOfficialPacks(
	name: string,
	paths: readonly string[],
): ResolvedSkillRepository | undefined {
	const profile = researchSkillProfile(name);
	if (profile) {
		const sourceEntry = RESEARCH_SKILL_SOURCES.find((entry) => entry.id === profile.source);
		if (sourceEntry) {
			return {
				repository: `https://github.com/${sourceEntry.repository}`,
				...(profile.path ? { path: profile.path } : {}),
			};
		}
	}
	for (const candidate of paths) {
		const normalizedPath = candidate.replaceAll("\\", "/");
		const sourceEntry = RESEARCH_SKILL_SOURCES.find((entry) =>
			entry.skills.some(
				(skill) =>
					normalizedPath.endsWith(`/${skill.path}`) ||
					normalizedPath.endsWith(`/skills/${skill.name}/SKILL.md`),
			),
		);
		if (!sourceEntry) continue;
		const locked = sourceEntry.skills.find(
			(skill) =>
				normalizedPath.endsWith(`/${skill.path}`) ||
				normalizedPath.endsWith(`/skills/${skill.name}/SKILL.md`),
		);
		return {
			repository: `https://github.com/${sourceEntry.repository}`,
			...(locked?.path ? { path: locked.path } : {}),
		};
	}
	return undefined;
}

function resolveFromSkillLock(
	name: string,
	paths: readonly string[],
	lock: Record<string, SkillLockEntry>,
): ResolvedSkillRepository | undefined {
	const keys = new Set<string>([name]);
	for (const candidate of paths) {
		const dirName = basename(dirname(candidate));
		if (dirName) keys.add(dirName);
	}
	for (const key of keys) {
		const entry = Object.hasOwn(lock, key) ? lock[key] : undefined;
		if (!entry || typeof entry !== "object") continue;
		const repository =
			(typeof entry.sourceUrl === "string" ? normalizeRepositoryUrl(entry.sourceUrl) : undefined) ??
			(typeof entry.source === "string" ? normalizeRepositoryUrl(entry.source, true) : undefined);
		if (!repository) continue;
		const relPath = typeof entry.skillPath === "string" ? entry.skillPath.replace(/^\/+/u, "") : undefined;
		return { repository, ...(relPath ? { path: relPath } : {}) };
	}
	return undefined;
}

function isWithinDir(filePath: string, rootDir: string): boolean {
	const rel = relative(resolve(rootDir), resolve(filePath));
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveFromCustomRepos(
	input: SkillRepositoryInput,
	paths: readonly string[],
	repos: readonly StoredSkillRepoEntry[],
): ResolvedSkillRepository | undefined {
	for (const repo of repos) {
		const sourceUrl = typeof repo.source === "string" ? normalizeRepositoryUrl(repo.source, true) : undefined;
		if (!sourceUrl) continue;
		if (typeof repo.installRoot === "string") {
			const roots = candidatePaths(repo.installRoot);
			for (const candidate of paths) {
				for (const root of roots) {
					if (isWithinDir(candidate, root)) {
						const rel = relative(root, candidate).replaceAll("\\", "/");
						return { repository: sourceUrl, ...(rel ? { path: rel } : {}) };
					}
				}
			}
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

function resolveGitConfigPath(repoRoot: string): string | undefined {
	const dotGit = join(repoRoot, ".git");
	if (!existsSync(dotGit)) return undefined;
	try {
		const info = statSync(dotGit);
		if (info.isDirectory()) return join(dotGit, "config");
		if (!info.isFile()) return undefined;
		const pointer = readFileSync(dotGit, "utf8")
			.match(/^gitdir:\s*(.+)$/mu)?.[1]
			?.trim();
		if (!pointer) return undefined;
		const gitDir = isAbsolute(pointer) ? pointer : resolve(repoRoot, pointer);
		const directConfig = join(gitDir, "config");
		if (existsSync(directConfig)) return directConfig;
		const commonDirPath = join(gitDir, "commondir");
		if (!existsSync(commonDirPath)) return undefined;
		const commonRel = readFileSync(commonDirPath, "utf8").trim();
		if (!commonRel) return undefined;
		return join(resolve(gitDir, commonRel), "config");
	} catch {
		return undefined;
	}
}

function resolveFromSinglePathAncestors(
	filePath: string,
	resolvedHome: string,
): ResolvedSkillRepository | undefined {
	if (!isAbsolute(filePath)) return undefined;
	const homeReal = safeRealpath(resolvedHome) ?? resolvedHome;
	const withinHome = isWithinDir(filePath, resolvedHome) || isWithinDir(filePath, homeReal);
	let current = resolve(dirname(filePath));
	for (let i = 0; i < MAX_ANCESTOR_LEVELS; i++) {
		if (current === resolvedHome || current === homeReal) break;
		if (withinHome && !isWithinDir(current, resolvedHome) && !isWithinDir(current, homeReal)) break;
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
		const gitConfig = resolveGitConfigPath(current);
		const gitOrigin = gitConfig ? parseGitOriginUrl(gitConfig) : undefined;
		if (gitOrigin) return { repository: gitOrigin };
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return undefined;
}

function resolveFromAncestors(
	paths: readonly string[],
	homeDir: string,
): ResolvedSkillRepository | undefined {
	const resolvedHome = resolve(homeDir);
	for (const candidate of paths) {
		const hit = resolveFromSinglePathAncestors(candidate, resolvedHome);
		if (hit) return hit;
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
	const customRepos = loadCustomSkillRepos(agentDir, homeDir, options?.userDataDir);
	return (input) => {
		const paths = candidatePaths(input.filePath);
		return (
			resolveFromOfficialPacks(input.name, paths) ??
			resolveFromSkillLock(input.name, paths, skillLock) ??
			resolveFromCustomRepos(input, paths, customRepos) ??
			resolveFromAncestors(paths, homeDir) ??
			resolveFromFrontmatter(input.filePath)
		);
	};
}

export function resolveSkillRepository(
	input: SkillRepositoryInput,
	options?: SkillRepositoryResolveOptions,
): ResolvedSkillRepository | undefined {
	return createSkillRepositoryResolver(options)(input);
}
