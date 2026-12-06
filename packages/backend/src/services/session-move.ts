import { lstat, readFile, realpath, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** 移动会话所需的宿主能力：SDK 分叉经 session-engine，删除走既有 deleteSession（关会话 + 删文件 + 清 trace）。 */
export interface SessionMoveDeps {
	/** 会话已载入时返回是否正在运行 / 压缩；未载入返回 undefined */
	busy(sessionId: string): boolean | undefined;
	/** 目标项目是否受信任（未信任项目拒绝迁入，不绕过信任） */
	isProjectTrusted?(targetCwd: string): boolean;
	/** 允许迁出的会话根目录（拒绝子会话与任意磁盘路径） */
	sessionsRoot?: string;
	/** 把会话完整历史分叉到目标目录对应的项目，返回新会话文件路径 */
	forkToCwd(sourceFile: string, targetCwd: string): string;
	deleteSession(sessionId: string, sessionFile: string): Promise<void>;
	log: { info(message: string, ...args: unknown[]): void };
}

export interface SessionMoveInput {
	sessionId: string;
	sessionFile: string;
	targetCwd: string;
}

async function assertInsideSessionsRoot(sessionFile: string, sessionsRoot: string): Promise<void> {
	const root = await realpath(sessionsRoot).catch(() => resolve(sessionsRoot));
	const target = await realpath(sessionFile).catch(() => resolve(sessionFile));
	const rel = relative(root, target);
	if (isAbsolute(rel) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`))
		throw new Error(`Session file is outside the sessions directory: ${sessionFile}`);
}

/** Verify a session file path is a regular `.jsonl` file directly inside one of the allowed session roots. */
export async function assertDeletableSessionFile(
	sessionFile: string,
	allowedRoots: readonly string[],
): Promise<void> {
	if (!isAbsolute(sessionFile) || sessionFile.includes("\0") || !sessionFile.endsWith(".jsonl")) {
		throw new Error(`Session file is outside the sessions directory: ${sessionFile}`);
	}
	const info = await lstat(sessionFile);
	if (info.isSymbolicLink() || !info.isFile()) {
		throw new Error(`Session file must be a regular file: ${sessionFile}`);
	}
	const targetDir = await realpath(dirname(sessionFile));
	const roots = await Promise.all(allowedRoots.map((dir) => realpath(dir).catch(() => resolve(dir))));
	const inside = roots.some((root) => {
		const rel = relative(root, targetDir);
		return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
	});
	if (!inside) throw new Error(`Session file is outside the sessions directory: ${sessionFile}`);
}

async function headerCwd(file: string): Promise<string | undefined> {
	const firstLine = (await readFile(file, "utf8")).split("\n", 1)[0] ?? "";
	const header = JSON.parse(firstLine) as { type?: string; cwd?: unknown };
	return header.type === "session" && typeof header.cwd === "string" ? header.cwd : undefined;
}

async function assertDirectory(path: string): Promise<void> {
	if (!isAbsolute(path)) throw new Error(`Target project must be an absolute path: ${path}`);
	const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!info?.isDirectory()) throw new Error(`Target project folder does not exist: ${path}`);
}

/**
 * 把会话移到另一个项目（项目 = 工作目录）：先校验目标目录、项目信任、源路径边界与空闲态，
 * 用 SDK 把完整历史分叉到目标目录，回读新文件确认头部 cwd 已是目标，再删除原会话；
 * 删除失败则撤掉新副本，避免出现两份。运行中 / 压缩中的会话不允许移动。
 */
export async function moveSessionToProject(
	deps: SessionMoveDeps,
	input: SessionMoveInput,
): Promise<{ sessionFile: string }> {
	const targetCwd = resolve(input.targetCwd);
	await assertDirectory(targetCwd);
	if (deps.isProjectTrusted && !deps.isProjectTrusted(targetCwd))
		throw new Error(`Target project is not trusted: ${targetCwd}`);
	if (deps.sessionsRoot) await assertInsideSessionsRoot(input.sessionFile, deps.sessionsRoot);
	if (deps.busy(input.sessionId)) throw new Error("Cannot move a session while it is running or compacting");
	const sourceCwd = await headerCwd(input.sessionFile);
	if (!sourceCwd) throw new Error(`Not a session file: ${input.sessionFile}`);
	if (resolve(sourceCwd) === targetCwd) throw new Error("Session is already in this project");

	const movedFile = deps.forkToCwd(input.sessionFile, targetCwd);
	// 写后回读：新文件头部必须已是目标目录，否则撤掉副本（回读本身出错也撤掉并上抛）
	let movedCwd: string | undefined;
	try {
		movedCwd = await headerCwd(movedFile);
	} finally {
		if (movedCwd !== targetCwd) await unlink(movedFile).catch(() => undefined);
	}
	if (movedCwd !== targetCwd) throw new Error(`Moved session did not land in ${targetCwd}`);
	try {
		await deps.deleteSession(input.sessionId, input.sessionFile);
	} catch (error) {
		// 删除可能已删掉原文件、之后才失败（如清 trace）：原文件不在了就留下新副本，否则会话一份不剩
		const sourceKept = await stat(input.sessionFile).then(
			() => true,
			() => false,
		);
		if (sourceKept) await unlink(movedFile).catch(() => undefined);
		throw error;
	}
	deps.log.info("session moved", input.sessionId, { from: sourceCwd, to: targetCwd, movedFile });
	return { sessionFile: movedFile };
}
