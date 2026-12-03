import { realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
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

/** 能 realpath 就 realpath（去掉符号链接、/tmp → /private/tmp 之类），暂时不在的目录按原样保留。 */
export function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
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

const stateOf = (file: RosterFile): ProjectRosterState => ({
	projects: [...file.projects],
	legacyImported: file.legacyImported === true,
});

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
	/** 按 realpath 去重追加；条目保留原写法（旧名册里的路径就是会话 cwd，改写会让侧栏一项拆成两项）。 */
	const withRoots = (file: RosterFile, paths: readonly string[]): RosterFile => {
		const seen = new Set(file.projects.map(canonical));
		const projects = [...file.projects];
		for (const path of paths) {
			const key = canonical(path);
			if (seen.has(key) || key === daily) continue;
			seen.add(key);
			projects.push(path);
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

	async function isRegistered(root: string) {
		const { projects } = store.readStrictSync();
		if (projects.some((p) => canonical(p) === root)) return true;
		return (await options.listSessionCwds()).some((cwd) => isPlainPath(cwd) && canonical(cwd) === root);
	}

	return { list: async () => stateOf(store.readStrictSync()), add, remove, importLegacy, isRegistered };
}
