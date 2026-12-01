import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { HandoffCandidate, HandoffRecord } from "@drone/shared";

/**
 * 研究笔记由宿主落盘（T678）：用户在确认窗里同意采纳后，宿主按自己算出的路径写
 * `<项目>/research-notes/<标题 slug>[-n].md`。目录不能是符号链接；文件用 O_EXCL（+O_NOFOLLOW）新建，
 * 已有同名文件就换序号，从不覆盖；写完再核对一次目录没有被换成链接。模型不经手路径与内容。
 */

export const RESEARCH_NOTES_DIR = "research-notes";
const MAX_NAMES = 100;
const CREATE_NEW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

export interface WrittenNote {
	/** 相对项目根、以 / 分隔。 */
	path: string;
	sha256: string;
}

/** 文件名只含字母、数字和连字符（来自候选标题，不用候选里的任何路径）。 */
export function noteSlug(title: string): string {
	const dashed = title
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
	// 按码点截，不切开代理对（否则记下的路径和盘上的文件名对不上）。
	const slug = Array.from(dashed).slice(0, 60).join("").replace(/-+$/u, "");
	return slug || "note";
}

/** 笔记全文：标题、正文、依据，末行写明来自哪份交接的第几条候选。 */
export function noteText(record: HandoffRecord, candidate: HandoffCandidate, number: number): string {
	const sources = candidate.sources.map((source) => `- ${source.label}`);
	return [
		`# ${candidate.title}`,
		"",
		candidate.body.trim(),
		"",
		"## Sources",
		...sources,
		"",
		`> Adopted by the user from the ${record.toBotName} bot's handoff ${record.handoffId}, candidate #${number}; written by Drone.`,
		"",
	].join("\n");
}

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const absent = (error: unknown): undefined => {
	if (code(error) === "ENOENT") return undefined;
	throw error;
};

/** 约定目录：必须是项目根下真实的目录（不是符号链接）；没有就建。 */
async function notesDir(cwd: string): Promise<string> {
	const dir = join(await realpath(cwd), RESEARCH_NOTES_DIR);
	const before = await lstat(dir).catch(absent);
	if (!before)
		await mkdir(dir).catch((error: unknown) => {
			if (code(error) !== "EEXIST") throw error;
		});
	const info = await lstat(dir);
	if (info.isSymbolicLink() || !info.isDirectory())
		throw new Error(
			`research-notes-unsafe: ${RESEARCH_NOTES_DIR} must be a real folder, not a link or a file`,
		);
	return dir;
}

/** 新建一个文件写入全文；同名已存在（含指向别处的链接）就换下一个序号。 */
async function createNew(dir: string, slug: string, content: string): Promise<string> {
	for (let n = 1; n <= MAX_NAMES; n++) {
		const name = n === 1 ? `${slug}.md` : `${slug}-${n}.md`;
		const handle = await open(join(dir, name), CREATE_NEW, 0o644).catch((error: unknown) => {
			if (code(error) === "EEXIST" || code(error) === "ELOOP") return undefined;
			throw error;
		});
		if (!handle) continue;
		try {
			await handle.writeFile(content, "utf8");
			await mustBeInside(dir, name, handle);
		} catch (error) {
			await discard(dir, name, handle);
			throw error;
		} finally {
			await handle.close();
		}
		return name;
	}
	throw new Error(`research-notes-full: ${MAX_NAMES} notes named ${slug} already exist`);
}

/** 目录下这个名字是不是我们打开的那个文件（按 dev/ino 认，不按路径）。 */
async function ours(dir: string, name: string, handle: FileHandle): Promise<boolean> {
	const [made, found] = await Promise.all([handle.stat(), lstat(join(dir, name)).catch(absent)]);
	return found?.dev === made.dev && found.ino === made.ino;
}

/**
 * 写后核对（T678 评审）：打开前目录可能被换成链接、打开后又换回来，只按路径看 realpath 发现不了，
 * 文件却落在了外面。所以要求目录仍是它自己，且目录下这个名字就是刚打开的文件。
 */
async function mustBeInside(dir: string, name: string, handle: FileHandle): Promise<void> {
	if ((await ours(dir, name, handle)) && (await realpath(dir)) === dir) return;
	throw new Error(`research-notes-unsafe: ${RESEARCH_NOTES_DIR} changed into a link while writing`);
}

/** 没写成：经文件句柄清空内容（文件可能在别处），能按名认出是同一个文件才删，不删别人的文件。 */
async function discard(dir: string, name: string, handle: FileHandle): Promise<void> {
	await handle.truncate(0);
	if (await ours(dir, name, handle)) await rm(join(dir, name), { force: true });
}

/** 写出一篇采纳的研究笔记；返回相对路径与内容摘要。目录在写的过程中被换过就清空刚写的文件并报错。 */
export async function writeResearchNote(cwd: string, slug: string, content: string): Promise<WrittenNote> {
	const name = await createNew(await notesDir(cwd), slug, content);
	return {
		path: `${RESEARCH_NOTES_DIR}/${name}`,
		sha256: createHash("sha256").update(content, "utf8").digest("hex"),
	};
}
