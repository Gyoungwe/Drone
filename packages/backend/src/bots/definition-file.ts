import { readFile } from "node:fs/promises";
import { type BotDraft, type BotMemoryAccess, DEFAULT_BOT_MEMORY_ACCESS } from "@drone/shared";
import { atomicWriteFile } from "../atomic-write";
import { parseFrontmatter } from "../session-engine/sdk";

/**
 * 写定义文件（只由用户经 Bot 页的保存 / 复制到达）。YAML 头每个值都写成 JSON（YAML 1.2 的子集），
 * 不需要 YAML 序列化依赖，读回由 parseFrontmatter 完成。
 */
export interface DefinitionFileFields extends BotDraft {
	id: string;
	/** 草稿标记：保存时沿用原文件的，界面不提供开关。 */
	draft?: boolean;
}

/** 缺省值（两层可读写）不写进文件，未改动的定义保持原样。 */
const memoryAccessEntry = (access: BotMemoryAccess | undefined) =>
	access &&
	(access.global !== DEFAULT_BOT_MEMORY_ACCESS.global || access.project !== DEFAULT_BOT_MEMORY_ACCESS.project)
		? { global: access.global, project: access.project }
		: undefined;

export function serializeDefinition(fields: DefinitionFileFields): string {
	const entries: Array<[string, unknown]> = [
		["id", fields.id],
		["name", fields.name],
		["description", fields.description],
		["tools", fields.tools],
		["model", fields.model],
		["mcpServers", fields.mcpServers?.length ? fields.mcpServers : undefined],
		["memory", fields.memory],
		["schedule", fields.schedule?.length ? fields.schedule : undefined],
		["playbooks", fields.playbooks?.length ? fields.playbooks : undefined],
		["avatar", fields.avatar],
		["draft", fields.draft ? true : undefined],
		["enabled", fields.enabled === false ? false : undefined],
		["memoryAccess", memoryAccessEntry(fields.memoryAccess)],
		["permission", fields.permission === "full" ? "full" : undefined],
		// 写了就原样写（空列表对 bot 子会话有意义：不加载技能）；缺省不写。
		["skills", fields.skills],
		["extensions", fields.extensions],
	];
	const header = entries
		.filter(([, value]) => value !== undefined && value !== "")
		.map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
	return ["---", ...header, "---", "", fields.prompt.trim(), ""].join("\n");
}

/** 同目录临时文件 + rename 原子写，写前经 Pi 1.9 `parseFrontmatter` 校验并写后回读核对内容。 */
export async function writeDefinitionFile(path: string, content: string): Promise<void> {
	parseFrontmatter(content);
	await atomicWriteFile(path, content);
	if ((await readFile(path, "utf8")) !== content)
		throw new Error(`Bot definition readback mismatch: ${path}`);
}
