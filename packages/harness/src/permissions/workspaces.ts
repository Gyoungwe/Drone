import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const MAX_ALLOWED_PATTERNS = 200;

export interface WorkspaceProjectEntry {
	roots: string[];
	allowed: string[];
}

export interface WorkspacesConfig {
	version: 1;
	projects: Record<string, WorkspaceProjectEntry>;
}

export function emptyWorkspaces(): WorkspacesConfig {
	return { version: 1, projects: {} };
}

export function workspaceConfigPath(agentDir: string): string {
	return join(agentDir, "drone", "workspaces.json");
}

function resolveReadableWorkspacesPath(agentDir: string): string {
	const current = workspaceConfigPath(agentDir);
	if (existsSync(current)) return current;
	const legacy = join(agentDir, "workspaces.json");
	return existsSync(legacy) ? legacy : current;
}

function parseEntry(raw: unknown): WorkspaceProjectEntry | null {
	if (typeof raw !== "object" || raw === null) return null;
	const input = raw as { roots?: unknown; allowed?: unknown };
	const roots = Array.isArray(input.roots)
		? input.roots.filter((r): r is string => typeof r === "string" && r.length > 0)
		: [];
	const allowed = Array.isArray(input.allowed)
		? input.allowed.filter((p): p is string => typeof p === "string" && p.length > 0)
		: [];
	return { roots, allowed };
}

function parseWorkspaces(raw: unknown): WorkspacesConfig {
	const config = emptyWorkspaces();
	if (typeof raw !== "object" || raw === null) return config;
	const projects = (raw as { projects?: unknown }).projects;
	if (typeof projects !== "object" || projects === null) return config;
	for (const [root, entry] of Object.entries(projects as Record<string, unknown>)) {
		if (!isAbsolute(root)) continue;
		const parsed = parseEntry(entry);
		if (parsed) config.projects[root] = parsed;
	}
	return config;
}

export function loadWorkspaces(agentDir: string): WorkspacesConfig {
	const path = resolveReadableWorkspacesPath(agentDir);
	if (!existsSync(path)) return emptyWorkspaces();
	try {
		return parseWorkspaces(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return emptyWorkspaces();
	}
}

export function createWorkspacesLoader(agentDir: string): () => WorkspacesConfig {
	let cached:
		| { path: string; mtimeMs: number | null; size: number | null; config: WorkspacesConfig }
		| undefined;
	return () => {
		const path = resolveReadableWorkspacesPath(agentDir);
		let mtimeMs: number | null = null;
		let size: number | null = null;
		try {
			const st = statSync(path);
			mtimeMs = st.mtimeMs;
			size = st.size;
		} catch {
			mtimeMs = null;
			size = null;
		}
		if (cached && cached.path === path && cached.mtimeMs === mtimeMs && cached.size === size) {
			return cached.config;
		}
		const config = loadWorkspaces(agentDir);
		cached = { path, mtimeMs, size, config };
		return config;
	};
}

/** Atomically remember a project-scoped allowAlways pattern in `<agentDir>/drone/workspaces.json`. */
export function rememberProjectPattern(agentDir: string, projectRoot: string, pattern: string): void {
	const trimmed = pattern.trim();
	if (!trimmed) return;
	const key = resolve(projectRoot);
	const path = workspaceConfigPath(agentDir);
	const config = loadWorkspaces(agentDir);
	const entry = config.projects[key] ?? { roots: [], allowed: [] };
	if (!entry.allowed.includes(trimmed)) {
		entry.allowed.push(trimmed);
		if (entry.allowed.length > MAX_ALLOWED_PATTERNS) {
			entry.allowed.splice(0, entry.allowed.length - MAX_ALLOWED_PATTERNS);
		}
	}
	config.projects[key] = entry;
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}
