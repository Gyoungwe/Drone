import { lstatSync, realpathSync, statSync } from "node:fs";
import { lstat, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type ProjectMeta,
	type ProjectMetaPatch,
	ProjectMetaSchema,
	type ProjectSpaceItem,
	validateRemoteDirPath,
} from "@drone/shared";
import { Check } from "typebox/value";
import { JsonStore, JsonStoreCorruptedError } from "../json-store";
import { dailyWorkspaceDir } from "../memory/placement";
import type { StorageRegistry } from "../storage/registry";
import { canonical, realpathAsync } from "./project-roster";

/** `<项目>/.pi/project-space.json`：Pi 1.7 在项目 .pi/ 下只用 settings.json、skills/prompts/themes/extensions、npm/git、SYSTEM.md 等名字。 */
export const PROJECT_SPACE_FILE = "project-space.json";
const VERSION = 1;
const KNOWN = [
	"description",
	"stage",
	"defaultHost",
	"remoteDir",
	"remoteBindingSource",
	"botIds",
	"goal",
	"aliases",
	"items",
] as const;

type SpaceFile = Record<string, unknown>;

export interface ProjectSpaceHost {
	/** 项目信任现状（传入的是 realpath 后的项目根）。 */
	isTrusted(root: string): boolean;
	/** 项目名册（用户添加过或有会话历史的项目）里有没有这个根（realpath 后）。 */
	isRegistered(root: string): Promise<boolean>;
	/** 主机名册里的主机 id。 */
	listHostIds(): Promise<readonly string[]>;
	/** 存储登记：每个项目的元数据文件登记成一个发现根。 */
	storage: Pick<StorageRegistry, "registerDiscoveredRoot">;
	/** 测试注入；缺省为当前用户家目录与 ~/.drone/daily。 */
	home?: string;
	dailyDir?: string;
}

export interface ProjectSpaceService {
	get(cwd: string): Promise<ProjectMeta>;
	set(cwd: string, patch: ProjectMetaPatch): Promise<ProjectMeta>;
}

const isEnoent = (error: unknown) => (error as { code?: string } | null)?.code === "ENOENT";

/** 系统目录本身不当课题（realpath 后比较，macOS 的 /tmp、/var、/etc 落在 /private 下）。 */
const SYSTEM_DIRS = new Set(
	[
		"/Applications",
		"/Library",
		"/System",
		"/Users",
		"/Volumes",
		"/bin",
		"/boot",
		"/dev",
		"/etc",
		"/home",
		"/lib",
		"/opt",
		"/private",
		"/private/etc",
		"/private/tmp",
		"/private/var",
		"/proc",
		"/root",
		"/sbin",
		"/sys",
		"/tmp",
		"/usr",
		"/var",
	].map(canonical),
);

/** 家目录本身及其上层、文件系统根、系统目录、日常空间（含其下）一律不当课题。 */
export function protectedRootReason(root: string, home: string, daily: string): string | null {
	if (root === home || home.startsWith(root.endsWith(sep) ? root : root + sep)) return "家目录及其上层";
	if (root === parse(root).root || SYSTEM_DIRS.has(root)) return "系统目录";
	if (root === daily || root.startsWith(daily + sep)) return "日常空间";
	return null;
}

/** 只接受不含 `..` 的绝对路径，返回 realpath 后的项目根。 */
export function projectRoot(cwd: string): string {
	if (!isAbsolute(cwd) || cwd.split(/[\\/]/).includes(".."))
		throw new Error(`项目路径须是不含 .. 的绝对路径：${cwd}`);
	const root = realpathSync(cwd);
	if (!statSync(root).isDirectory()) throw new Error(`项目路径不是文件夹：${cwd}`);
	return root;
}

/** `.pi` 与元数据文件都不许是符号链接，`.pi` 的真实路径也须仍在项目根下（上层目录被换成链接同样拒绝）。 */
export function assertProjectSpaceContained(root: string): void {
	const dir = join(root, ".pi");
	for (const path of [dir, join(dir, PROJECT_SPACE_FILE)]) {
		try {
			if (lstatSync(path).isSymbolicLink()) throw new Error(`拒绝经符号链接读写课题元数据：${path}`);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	try {
		if (realpathSync(dir) !== dir) throw new Error(`拒绝经符号链接读写课题元数据：${dir}`);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

/** 异步版 `projectRoot`：走 libuv 异步 IO，并与同步 `realpathSync` 语义一致。 */
export async function projectRootAsync(cwd: string): Promise<string> {
	if (!isAbsolute(cwd) || cwd.split(/[\\/]/).includes(".."))
		throw new Error(`项目路径须是不含 .. 的绝对路径：${cwd}`);
	const root = await realpathAsync(cwd);
	if (!(await stat(root)).isDirectory()) throw new Error(`项目路径不是文件夹：${cwd}`);
	return root;
}

/** 异步版 `assertProjectSpaceContained`：走 libuv 异步 IO，并与同步 `realpathSync` 语义一致。 */
export async function assertProjectSpaceContainedAsync(root: string): Promise<void> {
	const dir = join(root, ".pi");
	for (const path of [dir, join(dir, PROJECT_SPACE_FILE)]) {
		try {
			if ((await lstat(path)).isSymbolicLink()) throw new Error(`拒绝经符号链接读写课题元数据：${path}`);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	try {
		if ((await realpathAsync(dir)) !== dir) throw new Error(`拒绝经符号链接读写课题元数据：${dir}`);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

function pickMeta(file: SpaceFile): ProjectMeta {
	const meta: Record<string, unknown> = {};
	for (const key of KNOWN) if (key in file) meta[key] = file[key];
	return meta as ProjectMeta;
}

/** 损坏、版本不认识或已知字段不合规都报错，免得用新值整份覆盖掉别人的文件。 */
export function parseProjectSpaceFile(path: string, raw: string): SpaceFile {
	const value: unknown = JSON.parse(raw);
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new JsonStoreCorruptedError(path, new Error("project-space.json is not an object"));
	const file = value as SpaceFile;
	if (file.v !== VERSION) throw new Error(`课题元数据版本不受支持（v=${String(file.v)}）：${path}`);
	const meta = pickMeta(file);
	if (!Check(ProjectMetaSchema, meta))
		throw new JsonStoreCorruptedError(path, new Error("project-space.json has invalid fields"));
	if (meta.remoteDir !== undefined) {
		try {
			validateRemoteDirPath(meta.remoteDir);
		} catch (error) {
			throw new JsonStoreCorruptedError(path, error);
		}
	}
	return file;
}

function storeFor(root: string, storage: ProjectSpaceHost["storage"]): JsonStore<SpaceFile> {
	const path = join(root, ".pi", PROJECT_SPACE_FILE);
	const registered = storage.registerDiscoveredRoot("project-space", path, "project/project-space", "config");
	return new JsonStore<SpaceFile>({
		path,
		storageId: registered.id,
		defaultValue: () => ({ v: VERSION }),
		parse: (raw) => parseProjectSpaceFile(path, raw),
	});
}

function normalizeItems(items: readonly ProjectSpaceItem[]): ProjectSpaceItem[] {
	const seen = new Set<string>();
	const out: ProjectSpaceItem[] = [];
	for (const item of items) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		const title = item.title.trim();
		const doneMeans = item.doneMeans?.trim();
		const notes = item.notes?.trim();
		out.push({
			id: item.id,
			title,
			status: item.status,
			...(doneMeans ? { doneMeans } : {}),
			...(notes ? { notes } : {}),
			updatedAt: item.updatedAt,
		});
	}
	return out;
}

/** 把补丁合到文件上：缺省不动，空串 / 空数组清掉；已知字段合并后整体按契约校验。 */
function applyPatch(file: SpaceFile, patch: ProjectMetaPatch): SpaceFile {
	const next: SpaceFile = { ...file, v: VERSION };
	const assign = (key: (typeof KNOWN)[number], value: string | string[] | ProjectSpaceItem[] | undefined) => {
		if (value === undefined) return;
		if (value.length === 0) delete next[key];
		else next[key] = value;
	};
	assign("description", patch.description?.trim());
	assign("stage", patch.stage?.trim());
	assign("defaultHost", patch.defaultHost);
	if (patch.remoteDir !== undefined) {
		const trimmed = patch.remoteDir.trim();
		if (trimmed.length === 0) delete next.remoteDir;
		else next.remoteDir = validateRemoteDirPath(trimmed);
	}
	assign("remoteBindingSource", patch.remoteBindingSource);
	assign("botIds", patch.botIds && [...new Set(patch.botIds)]);
	assign("goal", patch.goal?.trim());
	assign("aliases", patch.aliases && [...new Set(patch.aliases.map(canonical))]);
	assign("items", patch.items && normalizeItems(patch.items));
	const meta = pickMeta(next);
	if (!Check(ProjectMetaSchema, meta)) throw new Error("课题元数据超出长度或取值限制");
	return next;
}

export function createProjectSpaceService(host: ProjectSpaceHost): ProjectSpaceService {
	const home = canonical(host.home ?? homedir());
	const daily = canonical(host.dailyDir ?? dailyWorkspaceDir());
	/** 读之前与 rename 之前（都在写队列内）重验：路径没被换、没有符号链接、项目仍受信任。 */
	const guard = (cwd: string, root: string) => {
		if (projectRoot(cwd) !== root) throw new Error(`项目路径在写入过程中变了：${cwd}`);
		assertProjectSpaceContained(root);
		if (!host.isTrusted(root)) throw new Error(`项目未信任，不能写课题元数据：${root}`);
	};
	/** 只有已登记、且不是家目录 / 系统目录 / 日常空间的项目才算课题；返回不算的原因。 */
	const unregisteredReason = async (root: string) =>
		protectedRootReason(root, home, daily) ??
		((await host.isRegistered(root)) ? null : "未添加进 Drone 的目录");

	async function get(cwd: string): Promise<ProjectMeta> {
		const root = await projectRootAsync(cwd);
		if (!host.isTrusted(root) || (await unregisteredReason(root))) return {};
		await assertProjectSpaceContainedAsync(root);
		const path = join(root, ".pi", PROJECT_SPACE_FILE);
		host.storage.registerDiscoveredRoot("project-space", path, "project/project-space", "config");
		try {
			return pickMeta(parseProjectSpaceFile(path, await readFile(path, "utf8")));
		} catch (error) {
			if (isEnoent(error)) return {};
			if (error instanceof SyntaxError) throw new JsonStoreCorruptedError(path, error);
			throw error;
		}
	}

	async function set(cwd: string, patch: ProjectMetaPatch): Promise<ProjectMeta> {
		const root = projectRoot(cwd);
		const reason = await unregisteredReason(root);
		if (reason) throw new Error(`不能写课题元数据（${reason}）：${root}`);
		guard(cwd, root);
		if (patch.defaultHost && !(await host.listHostIds()).includes(patch.defaultHost))
			throw new Error(`主机名册里没有这台主机：${patch.defaultHost}`);
		const path = join(root, ".pi", PROJECT_SPACE_FILE);
		return storeFor(root, host.storage).updateChecked((file) => applyPatch(file, patch), {
			check: async () => guard(cwd, root),
			readBack: async (written) => {
				if (!isDeepStrictEqual(parseProjectSpaceFile(path, await readFile(path, "utf8")), written))
					throw new Error(`课题元数据回读与写入不一致：${path}`);
				return pickMeta(written);
			},
		});
	}

	return { get, set };
}

type AliasOptions = Pick<ProjectSpaceHost, "isTrusted" | "isRegistered" | "home" | "dailyDir">;

async function loadRegisteredProjectMeta(
	root: string,
	options: AliasOptions,
): Promise<ProjectMeta | undefined> {
	const home = canonical(options.home ?? homedir());
	const daily = canonical(options.dailyDir ?? dailyWorkspaceDir());
	if (protectedRootReason(root, home, daily)) return undefined;
	if (!options.isTrusted(root)) return undefined;
	if (!(await options.isRegistered(root))) return undefined;
	assertProjectSpaceContained(root);
	const path = join(root, ".pi", PROJECT_SPACE_FILE);
	return pickMeta(parseProjectSpaceFile(path, await readFile(path, "utf8")));
}

/** Returns only explicitly registered, existing alias directories for a trusted project. */
export async function loadProjectSpaceAliases(cwd: string, options: AliasOptions): Promise<string[]> {
	try {
		const root = projectRoot(cwd);
		const meta = await loadRegisteredProjectMeta(root, options);
		if (!meta) return [];
		const aliases = new Set<string>();
		for (const alias of meta.aliases ?? []) {
			if (!isAbsolute(alias) || alias.split(/[\\/]/u).includes("..")) continue;
			try {
				const resolved = realpathSync(alias);
				if (statSync(resolved).isDirectory() && resolved !== root) aliases.add(resolved);
			} catch {
				// Missing or unreadable aliases stay opt-in but are not searchable until they exist.
			}
		}
		return [...aliases];
	} catch {
		return [];
	}
}
