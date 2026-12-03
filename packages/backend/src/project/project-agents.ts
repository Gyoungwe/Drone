import { constants, lstatSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROJECT_AGENTS_MAX_BYTES, type ProjectAgentsFile } from "@drone/shared";
import { JsonStore } from "../json-store";
import { dailyWorkspaceDir } from "../memory/placement";
import { canonical } from "./project-roster";
import { type ProjectSpaceHost, projectRoot, protectedRootReason } from "./project-space";

/** 课题研究口径 = 项目根目录的 AGENTS.md（Pi 每次会话都读进上下文）。只操作这一个文件。 */
export const PROJECT_AGENTS_FILE = "AGENTS.md";

export type ProjectAgentsHost = Pick<
	ProjectSpaceHost,
	"isTrusted" | "isRegistered" | "storage" | "home" | "dailyDir"
>;

export interface ProjectAgentsService {
	read(cwd: string): Promise<ProjectAgentsFile>;
	write(cwd: string, text: string): Promise<ProjectAgentsFile>;
}

const codeOf = (error: unknown) => (error as { code?: string } | null)?.code;
const symlinkError = (path: string) => new Error(`拒绝经符号链接读写 AGENTS.md：${path}`);

/** 文件已存在时须是普通文件且不是符号链接（lstat 不跟随）；返回它的权限位，不存在返回 undefined。 */
function assertPlainFile(path: string): number | undefined {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) throw symlinkError(path);
		if (!stat.isFile()) throw new Error(`AGENTS.md 不是普通文件：${path}`);
		return stat.mode & 0o7777;
	} catch (error) {
		if (codeOf(error) !== "ENOENT") throw error;
		return undefined;
	}
}

/** rename 后把权限位精确还原成原文件的（临时文件按 mode & ~umask 建，只会更严）；不跟随链接。 */
async function restoreMode(path: string, mode: number | undefined): Promise<void> {
	if (mode === undefined) return;
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		if (((await handle.stat()).mode & 0o7777) !== mode) await handle.chmod(mode);
	} finally {
		await handle.close();
	}
}

const result = (fields: Partial<ProjectAgentsFile> & { trusted: boolean }): ProjectAgentsFile => ({
	exists: false,
	tooLarge: false,
	text: "",
	...fields,
});

/** 不跟随链接打开（O_NOFOLLOW），读的就是这一个文件；超出上限不读正文。 */
async function readPlain(path: string): Promise<ProjectAgentsFile> {
	let handle: FileHandle;
	try {
		handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	} catch (error) {
		if (codeOf(error) === "ENOENT") return result({ trusted: true });
		if (codeOf(error) === "ELOOP") throw symlinkError(path);
		throw error;
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error(`AGENTS.md 不是普通文件：${path}`);
		if (stat.size > PROJECT_AGENTS_MAX_BYTES) return result({ trusted: true, exists: true, tooLarge: true });
		const text = await handle.readFile("utf8");
		if (Buffer.byteLength(text, "utf8") > PROJECT_AGENTS_MAX_BYTES)
			return result({ trusted: true, exists: true, tooLarge: true });
		return result({ trusted: true, exists: true, text });
	} finally {
		await handle.close();
	}
}

/**
 * 原子写复用 JsonStore 的同目录临时文件 + rename 与写队列；正文原样落盘，统一以一个换行结尾。
 * 改写时沿用原文件的权限位（mode），新建时 mode 为 undefined，按 umask 的默认权限。
 */
function storeFor(
	path: string,
	storage: ProjectAgentsHost["storage"],
	mode: number | undefined,
): JsonStore<string> {
	const registered = storage.registerDiscoveredRoot(
		"project-agents",
		path,
		"project/project-agents",
		"config",
	);
	return new JsonStore<string>({
		path,
		storageId: registered.id,
		mode,
		defaultValue: () => "",
		parse: (raw) => raw,
		serialize: (text) => (text.endsWith("\n") ? text.slice(0, -1) : text),
	});
}

export function createProjectAgentsService(host: ProjectAgentsHost): ProjectAgentsService {
	const home = canonical(host.home ?? homedir());
	const daily = canonical(host.dailyDir ?? dailyWorkspaceDir());
	/** 与课题元数据同一套边界：realpath 后的已登记项目，家目录 / 系统目录 / 日常空间一律拒绝。 */
	const registeredRoot = async (cwd: string) => {
		const root = projectRoot(cwd);
		const reason =
			protectedRootReason(root, home, daily) ??
			((await host.isRegistered(root)) ? null : "未添加进 Drone 的目录");
		if (reason) throw new Error(`不能读写 AGENTS.md（${reason}）：${root}`);
		return root;
	};

	async function read(cwd: string): Promise<ProjectAgentsFile> {
		const root = await registeredRoot(cwd);
		if (!host.isTrusted(root)) return result({ trusted: false });
		const path = join(root, PROJECT_AGENTS_FILE);
		assertPlainFile(path);
		return readPlain(path);
	}

	async function write(cwd: string, text: string): Promise<ProjectAgentsFile> {
		const root = await registeredRoot(cwd);
		const content = text.endsWith("\n") ? text : `${text}\n`;
		if (Buffer.byteLength(content, "utf8") > PROJECT_AGENTS_MAX_BYTES)
			throw new Error(`AGENTS.md 超过 ${PROJECT_AGENTS_MAX_BYTES / 1024} KB 上限`);
		const path = join(root, PROJECT_AGENTS_FILE);
		/** 写前与 rename 前（都在写队列内）重验：路径没被换、文件不是链接、项目仍受信任。 */
		const guard = async () => {
			if (projectRoot(cwd) !== root) throw new Error(`项目路径在写入过程中变了：${cwd}`);
			assertPlainFile(path);
			if (!host.isTrusted(root)) throw new Error(`项目未信任，不能写 AGENTS.md：${root}`);
		};
		await guard();
		const mode = assertPlainFile(path);
		return storeFor(path, host.storage, mode).writeChecked(content, {
			check: guard,
			readBack: async () => {
				await restoreMode(path, mode);
				const back = await readPlain(path);
				if (back.text !== content) throw new Error(`AGENTS.md 回读与写入不一致：${path}`);
				return back;
			},
		});
	}

	return { read, write };
}
