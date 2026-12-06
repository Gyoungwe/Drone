import { DELIVER_TOOL, parseDeliveryArgs } from "@drone/shared";

/**
 * 未在后端打开的历史会话：直接读会话 .jsonl 文本提取对话目录（T805c）。
 * 只认 Pi 会话条目 `{ type: "message", message: { role, content } }`：
 * 用户消息取文本首行作为提问轮次；助手的 `deliver_files` 工具调用取交付文件。
 */

export interface JsonlToc {
	questions: string[];
	files: { path: string; title: string }[];
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null;

/** 坏行（截断的末行、非 JSON）返回 null，由调用方跳过。 */
function parseLine(line: string): unknown {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line);
	} catch {
		// 预览可能在行中截断：这一行不计入目录
		return null;
	}
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is Obj => isObj(block) && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

function deliveredIn(content: unknown): { path: string; title: string }[] {
	if (!Array.isArray(content)) return [];
	return content
		.filter((block): block is Obj => isObj(block) && block.type === "toolCall" && block.name === DELIVER_TOOL)
		.flatMap((block) => parseDeliveryArgs(JSON.stringify(block.arguments ?? {})))
		.map((file) => ({ path: file.path, title: file.title ?? "" }));
}

export function tocFromJsonl(text: string): JsonlToc {
	const questions: string[] = [];
	const files = new Map<string, { path: string; title: string }>();
	for (const line of text.split("\n")) {
		const entry = parseLine(line);
		if (!isObj(entry) || entry.type !== "message" || !isObj(entry.message)) continue;
		const { role, content } = entry.message;
		if (role === "user") {
			const first = contentText(content).trim().split("\n")[0]?.trim() ?? "";
			if (first) questions.push(first);
		} else if (role === "assistant") {
			for (const file of deliveredIn(content)) {
				files.delete(file.path);
				files.set(file.path, file);
			}
		}
	}
	return { questions, files: [...files.values()].toReversed() };
}
