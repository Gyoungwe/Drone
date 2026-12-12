import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { MESSAGES_FILE } from "@drone/shared/harness-contracts";

export { MESSAGES_FILE };

export interface PostInput {
	topic: string;
	message: string;
	closed?: boolean;
	sessionId?: string;
	at?: Date;
}

function formatTimestamp(at: Date): string {
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ${p(at.getHours())}:${p(at.getMinutes())}:${p(at.getSeconds())}`;
}

/** 构造单条消息条目（含尾部分隔线；多条 append 自然衔接） */
export function formatPostEntry(input: PostInput): string {
	const at = input.at ?? new Date();
	const source = input.sessionId ? ` · ${input.sessionId.slice(0, 8)}` : "";
	const closed = input.closed ? " · [CLOSED]" : "";
	const body = input.message.replace(/\s+$/, "");
	return `## ${formatTimestamp(at)}${source}${closed}\n\n${body}\n\n---\n`;
}

/**
 * 追加一条消息到 `<root>/<topic>/MESSAGES.md`（mkdir -p 频道目录）。
 * 返回 MESSAGES.md 绝对路径（调用方做 guard.markSelfWrite）。
 */
export async function appendPost(root: string, input: PostInput): Promise<string> {
	const dir = join(root, input.topic);
	await mkdir(dir, { recursive: true });
	const file = join(dir, MESSAGES_FILE);
	await appendFile(file, formatPostEntry(input), "utf8");
	return file;
}
