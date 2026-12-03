import { lstatSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type ProjectMeta, type ProjectMetaPatch, ProjectMetaSchema } from "@drone/shared";
import { Check } from "typebox/value";
import { JsonStore, JsonStoreCorruptedError } from "../json-store";
import type { StorageRegistry } from "../storage/registry";

/** `<项目>/.pi/project-space.json`：Pi 1.7 在项目 .pi/ 下只用 settings.json、skills/prompts/themes/extensions、npm/git、SYSTEM.md 等名字。 */
export const PROJECT_SPACE_FILE = "project-space.json";
const VERSION = 1;
const KNOWN = ["description", "stage", "defaultHost", "botIds"] as const;

type SpaceFile = Record<string, unknown>;

export interface ProjectSpaceHost {
	/** 项目信任现状（传入的是 realpath 后的项目根）。 */
	isTrusted(root: string): boolean;
	/** 主机名册里的主机 id。 */
	listHostIds(): Promise<readonly string[]>;
	/** 存储登记：每个项目的元数据文件登记成一个发现根。 */
	storage: Pick<StorageRegistry, "registerDiscoveredRoot">;
}

export interface ProjectSpaceService {
	get(cwd: string): Promise<ProjectMeta>;
	set(cwd: string, patch: ProjectMetaPatch): Promise<ProjectMeta>;
}

const isEnoent = (error: unknown) => (error as { code?: string } | null)?.code === "ENOENT";

/** 只接受不含 `..` 的绝对路径，返回 realpath 后的项目根。 */
function projectRoot(cwd: string): string {
	if (!isAbsolute(cwd) || cwd.split(/[\\/]/).includes(".."))
		throw new Error(`项目路径须是不含 .. 的绝对路径：${cwd}`);
	const root = realpathSync(cwd);
	if (!statSync(root).isDirectory()) throw new Error(`项目路径不是文件夹：${cwd}`);
	return root;
}

/** `.pi` 与元数据文件都不许是符号链接，`.pi` 的真实路径也须仍在项目根下（上层目录被换成链接同样拒绝）。 */
function assertContained(root: string): void {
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

function pickMeta(file: SpaceFile): ProjectMeta {
	const meta: Record<string, unknown> = {};
	for (const key of KNOWN) if (key in file) meta[key] = file[key];
	return meta as ProjectMeta;
}

/** 损坏、版本不认识或已知字段不合规都报错，免得用新值整份覆盖掉别人的文件。 */
function parseFile(path: string, raw: string): SpaceFile {
	const value: unknown = JSON.parse(raw);
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new JsonStoreCorruptedError(path, new Error("project-space.json is not an object"));
	const file = value as SpaceFile;
	if (file.v !== VERSION) throw new Error(`课题元数据版本不受支持（v=${String(file.v)}）：${path}`);
	if (!Check(ProjectMetaSchema, pickMeta(file)))
		throw new JsonStoreCorruptedError(path, new Error("project-space.json has invalid fields"));
	return file;
}

function storeFor(root: string, storage: ProjectSpaceHost["storage"]): JsonStore<SpaceFile> {
	const path = join(root, ".pi", PROJECT_SPACE_FILE);
	const registered = storage.registerDiscoveredRoot("project-space", path, "project/project-space", "config");
	return new JsonStore<SpaceFile>({
		path,
		storageId: registered.id,
		defaultValue: () => ({ v: VERSION }),
		parse: (raw) => parseFile(path, raw),
	});
}

/** 把补丁合到文件上：缺省不动，空串 / 空数组清掉；已知字段合并后整体按契约校验。 */
function applyPatch(file: SpaceFile, patch: ProjectMetaPatch): SpaceFile {
	const next: SpaceFile = { ...file, v: VERSION };
	const assign = (key: (typeof KNOWN)[number], value: string | string[] | undefined) => {
		if (value === undefined) return;
		if (value.length === 0) delete next[key];
		else next[key] = value;
	};
	assign("description", patch.description?.trim());
	assign("stage", patch.stage?.trim());
	assign("defaultHost", patch.defaultHost);
	assign("botIds", patch.botIds && [...new Set(patch.botIds)]);
	const meta = pickMeta(next);
	if (!Check(ProjectMetaSchema, meta)) throw new Error("课题元数据超出长度或取值限制");
	return next;
}

export function createProjectSpaceService(host: ProjectSpaceHost): ProjectSpaceService {
	/** 读之前与 rename 之前（都在写队列内）重验：路径没被换、没有符号链接、项目仍受信任。 */
	const guard = (cwd: string, root: string) => {
		if (projectRoot(cwd) !== root) throw new Error(`项目路径在写入过程中变了：${cwd}`);
		assertContained(root);
		if (!host.isTrusted(root)) throw new Error(`项目未信任，不能写课题元数据：${root}`);
	};

	async function get(cwd: string): Promise<ProjectMeta> {
		const root = projectRoot(cwd);
		if (!host.isTrusted(root)) return {};
		assertContained(root);
		return pickMeta(storeFor(root, host.storage).readStrictSync());
	}

	async function set(cwd: string, patch: ProjectMetaPatch): Promise<ProjectMeta> {
		const root = projectRoot(cwd);
		guard(cwd, root);
		if (patch.defaultHost && !(await host.listHostIds()).includes(patch.defaultHost))
			throw new Error(`主机名册里没有这台主机：${patch.defaultHost}`);
		const path = join(root, ".pi", PROJECT_SPACE_FILE);
		return storeFor(root, host.storage).updateChecked((file) => applyPatch(file, patch), {
			check: async () => guard(cwd, root),
			readBack: async (written) => {
				if (!isDeepStrictEqual(parseFile(path, await readFile(path, "utf8")), written))
					throw new Error(`课题元数据回读与写入不一致：${path}`);
				return pickMeta(written);
			},
		});
	}

	return { get, set };
}
