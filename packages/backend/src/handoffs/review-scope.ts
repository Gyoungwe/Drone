import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { HANDOFF_REVIEW_FILES_MAX, type HandoffReviewFile } from "@drone/shared";
import { Type } from "typebox";
import type { SubagentDefinition } from "../tools/subagent/agents";
import { scopedFile } from "./evidence";
import { REVIEW_BOT_ID } from "./work-extras";

/** 原因码：「要复核的文件」用错了地方、或有文件不在范围内。 */
export const REVIEW_FILES_REFUSED = "handoff-review-files";

/** subagent 工具的「要复核的文件」参数：模型只能给路径，哈希由宿主算。 */
export const reviewFilesParam = Type.Optional(
	Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), {
		minItems: 1,
		maxItems: HANDOFF_REVIEW_FILES_MAX,
		description:
			"Only for the review bot: paths of the files it must review (inside the working directory or authorized folders). The host records each file's content hash; give paths only.",
	}),
);

/**
 * 宿主算文件内容的 sha256：流式读（不把整份文件读进内存，超过 2 GiB 也能算）；只认普通文件
 * （非阻塞打开后按句柄核对，核对与读取之间被换成 FIFO、设备也不会卡住）。
 */
export async function sha256File(path: string): Promise<{ sha256: string; bytes: number }> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		if (!(await handle.stat()).isFile()) throw new Error(`not a regular file: ${path}`);
		const hash = createHash("sha256");
		let bytes = 0;
		for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) {
			hash.update(chunk);
			bytes += chunk.length;
		}
		return { sha256: hash.digest("hex"), bytes };
	} finally {
		await handle.close();
	}
}

/**
 * 派活前核对「要复核的文件」并算哈希：只认编号是审核 bot 的定义；每个路径解析符号链接后
 * 必须落在工作目录或已授权根目录内并且是文件（范围外与不存在用同一句拒绝）。
 */
export async function reviewFilesFor(
	agent: Pick<SubagentDefinition, "name" | "bot">,
	paths: readonly string[] | undefined,
	scope: { cwd: string; roots: readonly string[] },
): Promise<HandoffReviewFile[] | undefined> {
	if (!paths?.length) return undefined;
	if (agent.bot?.id !== REVIEW_BOT_ID)
		throw new Error(`${REVIEW_FILES_REFUSED}: review_files is only for the review bot, not "${agent.name}".`);
	if (paths.length > HANDOFF_REVIEW_FILES_MAX)
		throw new Error(`${REVIEW_FILES_REFUSED}: at most ${HANDOFF_REVIEW_FILES_MAX} files per review.`);
	const cwd = await realpath(scope.cwd);
	const files = new Map<string, HandoffReviewFile>();
	const refused: string[] = [];
	for (const raw of paths) {
		const relative = await scopedFile(raw, scope);
		if (relative === undefined) {
			refused.push(raw);
			continue;
		}
		const path = resolve(cwd, relative);
		files.set(path, { path, ...(await sha256File(path)) });
	}
	if (refused.length)
		throw new Error(
			`${REVIEW_FILES_REFUSED}: file not available inside this work's working directory or authorized roots: ${refused.join(", ")}`,
		);
	return [...files.values()];
}

/** subagent 工具：每条派发各自核对（任何一条不合格整批拒绝，在任何模型启动之前）。 */
export function reviewFilesForAll(
	targets: ReadonlyArray<{ task: { review_files?: string[] }; cwd: string; agent: SubagentDefinition }>,
	recorder: { rootsFor(cwd: string): string[] } | undefined,
): Promise<Array<HandoffReviewFile[] | undefined>> {
	return Promise.all(
		targets.map(({ task, cwd, agent }) =>
			reviewFilesFor(agent, task.review_files, { cwd, roots: recorder?.rootsFor(cwd) ?? [] }),
		),
	);
}
