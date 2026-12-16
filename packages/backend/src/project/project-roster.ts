import { realpath, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import type { ProjectRosterState } from "@drone/shared";
import { JsonStore, JsonStoreCorruptedError } from "../json-store";
import { dailyWorkspaceDir } from "../memory/placement";
import { getAgentDir } from "../session-engine/engine";
import { droneDir } from "../storage/drone-dir";

/** `<agentDir>/drone/drone-projects.json`：用户添加进 Drone 的项目（侧栏「添加项目」）。 */
export const PROJECT_ROSTER_FILE = "drone-projects.json";
const VERSION = 1;

interface RosterFile {
	v: typeof VERSION;
	projects: string[];
	/** 渲染端 localStorage 旧名册已导入（导入一次，回读核对后渲染端才删旧数据）。 */
	legacyImported?: true;
}

export interface ProjectRoster {
	list(): Promise<ProjectRosterState>;
	/** 登记一个已存在的文件夹（realpath 后去重），返回名册里的这一项（已登记过则是原条目）与名册。 */
	add(cwd: string): Promise<{ root: string; roster: ProjectRosterState }>;
	/** 只从名册删掉，不删任何文件，也不改信任。 */
	remove(cwd: string): Promise<ProjectRosterState>;
	/** 一次性导入渲染端旧名册并打上完成标记；已导入过则原样返回。 */
	importLegacy(cwds: readonly string[]): Promise<ProjectRosterState>;
	/** realpath 后的项目根是否已登记：名册里，或会话历史里出现过（与侧栏项目列表同源）。 */
	isRegistered(root: string): Promise<boolean>;
}

export interface ProjectRosterOptions {
	/** 会话历史里出现过的 cwd。 */
	listSessionCwds(): Promise<readonly string[]>;
	agentDir?: string;
	dailyDir?: string;
}

const isPlainPath = (cwd: string) => isAbsolute(cwd) && !cwd.split(/[\\/]/).includes("..");

/**
 * 能 realpath 就 realpath（去掉符号链接、/tmp → /private/tmp 之类）；
 * 目标暂不存在时回溯到最近已存在祖先做 realpath 后拼接剩余段，避免软链祖先下未建目录失配。
 */
export function canonical(path: string): string {
	if (!path.trim()) return "";
	const resolved = resolve(path);
	try {
		return realpathSync(resolved);
	} catch {
		let cursor = resolved;
		for (;;) {
			const parent = dirname(cursor);
			if (parent === cursor) return resolved;
			cursor = parent;
			try {
				const realBase = realpathSync(cursor);
				const tail = relative(cursor, resolved);
				return tail ? join(realBase, tail) : realBase;
			} catch {
				// continue walking up to nearest existing ancestor
			}
		}
	}
}

/**
 * 非 native 异步 realpath（`util.promisify(fs.realpath)`）：
 * 在 Node.js 中与 `fs.realpathSync` 共享同一套 JS `lstat`/`readlink` 语义，
 * 既走 libuv 异步线程池（不阻塞主事件循环），又不会像 `fs/promises.realpath`（`uv_fs_realpath` /
 * `GetFinalPathNameByHandleW`）那样在 Windows 上展开 8.3 短路径（如 `RUNNER~1` → `runneradmin`），
 * 保证异步路径归一化与同步 `canonical()` / `realpathSync()` 跨平台逐字符一致。
 */
export const realpathAsync: (path: string) => Promise<string> = promisify(realpath);

export const DEFAULT_CANONICAL_TIMEOUT_MS = 1500;
const inFlightCanonical = new Map<string, Promise<string>>();
const timedOutCanonical = new Set<string>();

async function resolveCanonicalWalk(resolved: string): Promise<string> {
	try {
		return await realpathAsync(resolved);
	} catch {
		let cursor = resolved;
		for (;;) {
			const parent = dirname(cursor);
			if (parent === cursor) return resolved;
			cursor = parent;
			try {
				const realBase = await realpathAsync(cursor);
				const tail = relative(cursor, resolved);
				return tail ? join(realBase, tail) : realBase;
			} catch {
				// continue walking up to nearest existing ancestor
			}
		}
	}
}

/**
 * 异步版 `canonical`：走 `util.promisify(fs.realpath)`（libuv 异步执行，与 `realpathSync` 语义一致），
 * 同路径在途去重防打满 libuv 线程池，并带软超时降级到 `resolve(path)`，避免 macOS TCC 受保护目录在启动扫描阶段卡死 Node 主事件循环。
 */
export async function canonicalAsync(
	path: string,
	timeoutMs = DEFAULT_CANONICAL_TIMEOUT_MS,
): Promise<string> {
	if (!path.trim()) return "";
	const resolved = resolve(path);
	if (timeoutMs > 0 && timedOutCanonical.has(resolved)) return resolved;
	let work = inFlightCanonical.get(resolved);
	if (!work) {
		const started = resolveCanonicalWalk(resolved).finally(() => {
			if (inFlightCanonical.get(resolved) === started) inFlightCanonical.delete(resolved);
			timedOutCanonical.delete(resolved);
		});
		started.catch(() => undefined);
		inFlightCanonical.set(resolved, started);
		work = started;
	}
	if (timeoutMs <= 0) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<string>((done) => {
				timer = setTimeout(() => {
					if (inFlightCanonical.get(resolved) === work) timedOutCanonical.add(resolved);
					done(resolved);
				}, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function parseRoster(path: string, raw: string): RosterFile {
	const value = JSON.parse(raw) as Partial<RosterFile> | null;
	const projects = value?.projects;
	if (
		value?.v !== VERSION ||
		!Array.isArray(projects) ||
		!projects.every((p) => typeof p === "string" && isAbsolute(p))
	)
		throw new JsonStoreCorruptedError(path, new Error("drone-projects.json has an unexpected shape"));
	return value as RosterFile;
}

const stateOf = (file: RosterFile): ProjectRosterState => {
	const seen = new Set<string>();
	const projects: string[] = [];
	for (const entry of file.projects) {
		const normalized = canonical(entry);
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		projects.push(normalized);
	}
	return { projects, legacyImported: file.legacyImported === true };
};

const stateOfAsync = async (file: RosterFile): Promise<ProjectRosterState> => {
	const normalizedList = await Promise.all(file.projects.map((entry) => canonicalAsync(entry)));
	const seen = new Set<string>();
	const projects: string[] = [];
	for (const normalized of normalizedList) {
		if (!normalized || seen.has(normalized)) continue;
		seen.add(normalized);
		projects.push(normalized);
	}
	return { projects, legacyImported: file.legacyImported === true };
};

export function createProjectRoster(options: ProjectRosterOptions): ProjectRoster {
	const path = join(droneDir(options.agentDir ?? getAgentDir()), PROJECT_ROSTER_FILE);
	const daily = canonical(options.dailyDir ?? dailyWorkspaceDir());
	const store = new JsonStore<RosterFile>({
		path,
		storageId: "agent-projects",
		defaultValue: () => ({ v: VERSION, projects: [] }),
		parse: (raw) => parseRoster(path, raw),
	});
	/** 读改写 + 回读核对：落盘内容必须与写入值一致。 */
	const update = (mutate: (file: RosterFile) => RosterFile) =>
		store.updateChecked(mutate, {
			check: async () => {
				/* 名册在 agentDir 下，不经项目目录，没有额外的写入边界 */
			},
			readBack: async (written) => {
				if (!isDeepStrictEqual(parseRoster(path, await readFile(path, "utf8")), written))
					throw new Error(`项目名册回读与写入不一致：${path}`);
				return stateOf(written);
			},
		});
	/** 按 realpath 去重并统一落盘为规范路径（与会话列表同源归一化，消除 /tmp → /private/tmp 等重复项）。 */
	const withRoots = (file: RosterFile, paths: readonly string[]): RosterFile => {
		const seen = new Set<string>();
		const projects: string[] = [];
		for (const raw of [...file.projects, ...paths]) {
			const key = canonical(raw);
			if (seen.has(key) || key === daily) continue;
			seen.add(key);
			projects.push(key);
		}
		return { ...file, projects };
	};

	async function add(cwd: string) {
		if (!isPlainPath(cwd)) throw new Error(`项目路径须是不含 .. 的绝对路径：${cwd}`);
		const root = realpathSync(cwd);
		if (!statSync(root).isDirectory()) throw new Error(`项目路径不是文件夹：${cwd}`);
		if (root === daily) throw new Error("日常空间不是项目，不能添加");
		const roster = await update((file) => withRoots(file, [root]));
		return { root: roster.projects.find((p) => canonical(p) === root) ?? root, roster };
	}

	async function remove(cwd: string) {
		if (!isPlainPath(cwd)) throw new Error(`项目路径须是不含 .. 的绝对路径：${cwd}`);
		const target = canonical(cwd);
		return update((file) => ({ ...file, projects: file.projects.filter((p) => canonical(p) !== target) }));
	}

	async function importLegacy(cwds: readonly string[]) {
		const paths = cwds.filter(isPlainPath).map((cwd) => resolve(cwd));
		return update((file) =>
			file.legacyImported ? file : { ...withRoots(file, paths), legacyImported: true },
		);
	}

	async function readRosterAsync(): Promise<RosterFile> {
		try {
			return parseRoster(path, await readFile(path, "utf8"));
		} catch (error) {
			if ((error as { code?: string } | null)?.code === "ENOENT") return { v: VERSION, projects: [] };
			throw error;
		}
	}

	async function isRegistered(root: string) {
		const { projects } = await readRosterAsync();
		if ((await Promise.all(projects.map((p) => canonicalAsync(p)))).some((p) => p === root)) return true;
		const cwds = (await options.listSessionCwds()).filter(isPlainPath);
		return (await Promise.all(cwds.map((cwd) => canonicalAsync(cwd)))).some((p) => p === root);
	}

	return {
		list: async () => stateOfAsync(await readRosterAsync()),
		add,
		remove,
		importLegacy,
		isRegistered,
	};
}
