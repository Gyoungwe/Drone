import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { JsonStore } from "../json-store";
import { createLogger } from "../log";
import { droneDir } from "../storage/drone-dir";

const log = createLogger("workspace-store");

/** 每项目记忆条目上限（最旧淘汰；防无界增长） */
const MAX_ALLOWED_PATTERNS = 200;

import {
	emptyWorkspaces,
	parseWorkspaces,
	type WorkspaceProjectEntry,
	type WorkspacesConfig,
} from "@gyoungwe/drone-contracts";

export {
	emptyWorkspaces,
	type WorkspaceProjectEntry,
	type WorkspacesConfig,
} from "@gyoungwe/drone-contracts";
export function workspaceConfigPath(agentDir: string): string {
	return join(droneDir(agentDir), "workspaces.json");
}

/** 读取工作区配置；文件不存在/非法时返回空配置（不抛错） */
export function loadWorkspaces(agentDir: string): WorkspacesConfig {
	const store = workspacesStore(agentDir);
	return store.readSync();
}

function workspacesStore(agentDir: string): JsonStore<WorkspacesConfig> {
	return new JsonStore<WorkspacesConfig>({
		path: workspaceConfigPath(agentDir),
		storageId: "agent-workspaces",
		defaultValue: emptyWorkspaces,
		parse: (raw) => parseWorkspaces(JSON.parse(raw)),
	});
}

/**
 * 读改写（sync，权限应答热路径）：同目录 tmp+rename 原子写（修跨卷 EXDEV）；
 * 文件损坏时抛 JsonStoreCorruptedError 拒写（静默继续会用空配置覆盖真记忆），
 * 调用方（respondPermission）负责 catch 呈现。
 */
function mutateEntry(agentDir: string, projectRoot: string, mutate: (entry: WorkspaceProjectEntry) => void) {
	const store = workspacesStore(agentDir);
	store.updateSync((config) => {
		const key = resolve(projectRoot);
		const entry = config.projects[key] ?? { roots: [], allowed: [] };
		mutate(entry);
		if (entry.roots.length === 0 && entry.allowed.length === 0) {
			delete config.projects[key]; // 空条目回收，避免积累空对象
		} else {
			config.projects[key] = entry;
		}
		return config;
	});
}

/** 把 newRoot 加入项目的额外信任根（去重） */
export function addWorkspaceRoot(agentDir: string, projectRoot: string, newRoot: string): void {
	const root = resolve(newRoot);
	mutateEntry(agentDir, projectRoot, (entry) => {
		if (!entry.roots.includes(root)) entry.roots.push(root);
	});
	log.info("workspace root added", { projectRoot: resolve(projectRoot), root });
}

/** 移除项目的额外信任根 */
export function removeWorkspaceRoot(agentDir: string, projectRoot: string, root: string): void {
	const target = resolve(root);
	mutateEntry(agentDir, projectRoot, (entry) => {
		entry.roots = entry.roots.filter((r) => r !== target);
	});
	log.info("workspace root removed", { projectRoot: resolve(projectRoot), root: target });
}

/** 记录项目级 allowAlways 模式（去重；超限淘汰最旧） */
export function addAllowedPattern(agentDir: string, projectRoot: string, pattern: string): void {
	mutateEntry(agentDir, projectRoot, (entry) => {
		entry.allowed = entry.allowed.filter((p) => p !== pattern);
		entry.allowed.push(pattern);
		if (entry.allowed.length > MAX_ALLOWED_PATTERNS) {
			entry.allowed = entry.allowed.slice(entry.allowed.length - MAX_ALLOWED_PATTERNS);
		}
	});
	log.info("permission pattern remembered", { projectRoot: resolve(projectRoot), pattern });
}

/** 撤销一条项目级 allowAlways 模式（「本项目总是允许」的补救入口；只删不加） */
export function removeAllowedPattern(agentDir: string, projectRoot: string, pattern: string): void {
	mutateEntry(agentDir, projectRoot, (entry) => {
		entry.allowed = entry.allowed.filter((p) => p !== pattern);
	});
	log.info("permission pattern revoked", { projectRoot: resolve(projectRoot), pattern });
}

/** 只读检查某项目在 workspaces.json 中是否存在额外信任根或权限记忆。 */
export function hasWorkspaceProjectPrefs(agentDir: string, projectRoot: string): boolean {
	const entry = loadWorkspaces(agentDir).projects[resolve(projectRoot)];
	return Boolean(entry && (entry.roots.length > 0 || entry.allowed.length > 0));
}

/**
 * 项目目录迁移：把 sourceRoot 的 roots / allowed 合并去重到 targetRoot 并移除 sourceRoot 条目。
 * 返回是否实际迁移了非空配置。
 */
export function migrateWorkspaceProject(agentDir: string, sourceRoot: string, targetRoot: string): boolean {
	const fromKey = resolve(sourceRoot);
	const toKey = resolve(targetRoot);
	if (fromKey === toKey) return false;
	let migrated = false;
	const store = workspacesStore(agentDir);
	store.updateSync((raw) => {
		const config = parseWorkspaces(raw);
		const source = config.projects[fromKey];
		if (!source || (source.roots.length === 0 && source.allowed.length === 0)) return config;
		const existing = config.projects[toKey] ?? { roots: [], allowed: [] };
		const roots = [...new Set([...existing.roots, ...source.roots])];
		const mergedAllowed = [...new Set([...existing.allowed, ...source.allowed])];
		const allowed =
			mergedAllowed.length > MAX_ALLOWED_PATTERNS
				? mergedAllowed.slice(mergedAllowed.length - MAX_ALLOWED_PATTERNS)
				: mergedAllowed;
		config.projects[toKey] = { roots, allowed };
		delete config.projects[fromKey];
		migrated = true;
		return config;
	});
	if (migrated) log.info("workspace project migrated", { from: fromKey, to: toKey });
	return migrated;
}

/** mtime 缓存的配置读取（权限扩展每次 tool_call 前调用，修改即时生效） */
export function createWorkspacesLoader(agentDir: string): () => WorkspacesConfig {
	let cached: { mtimeMs: number | null; config: WorkspacesConfig } | undefined;
	return () => {
		const path = workspaceConfigPath(agentDir);
		let mtimeMs: number | null = null;
		try {
			mtimeMs = statSync(path).mtimeMs;
		} catch {
			mtimeMs = null;
		}
		if (cached && cached.mtimeMs === mtimeMs) return cached.config;
		const config = loadWorkspaces(agentDir);
		cached = { mtimeMs, config };
		return config;
	};
}

/**
 * 「允许此目录」的候选根启发式：从路径父目录向上找最近含 .git 的目录；
 * 无 .git 用父目录。home 本身/home 的祖先绝不作为根（防整个家目录放行）。
 */
export function suggestRootCandidate(absPath: string, home: string = homedir()): string | null {
	const unsafe = (dir: string): boolean =>
		dir === "/" || dir === home || home.startsWith(dir + sep) || dir === dirname(home);

	const parent = dirname(absPath);
	if (unsafe(parent)) return null;
	let dir = parent;
	for (;;) {
		if (existsSync(join(dir, ".git")) && !unsafe(dir)) return dir;
		const up = dirname(dir);
		if (up === dir) return parent;
		dir = up;
	}
}
