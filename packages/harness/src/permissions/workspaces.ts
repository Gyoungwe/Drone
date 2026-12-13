import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteFileSync } from "../fs-json.ts";

const MAX_ALLOWED_PATTERNS = 200;

import { emptyWorkspaces, parseWorkspaces, type WorkspacesConfig } from "@gyoungwe/drone-contracts";

export {
	emptyWorkspaces,
	type WorkspaceProjectEntry,
	type WorkspacesConfig,
} from "@gyoungwe/drone-contracts";
export function workspaceConfigPath(agentDir: string): string {
	return join(agentDir, "drone", "workspaces.json");
}

function resolveReadableWorkspacesPath(agentDir: string): string {
	const current = workspaceConfigPath(agentDir);
	if (existsSync(current)) return current;
	const legacy = join(agentDir, "workspaces.json");
	return existsSync(legacy) ? legacy : current;
}

function readWorkspaces(dir: string) {
	const file = resolveReadableWorkspacesPath(dir);
	return existsSync(file) ? parseWorkspaces(JSON.parse(readFileSync(file, "utf8"))) : emptyWorkspaces();
}
export function loadWorkspaces(agentDir: string): WorkspacesConfig {
	try {
		return readWorkspaces(agentDir);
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
	const config = readWorkspaces(agentDir);
	const entry = config.projects[key] ?? { roots: [], allowed: [] };
	if (!entry.allowed.includes(trimmed)) {
		entry.allowed.push(trimmed);
		if (entry.allowed.length > MAX_ALLOWED_PATTERNS) {
			entry.allowed.splice(0, entry.allowed.length - MAX_ALLOWED_PATTERNS);
		}
	}
	config.projects[key] = entry;
	atomicWriteFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}
