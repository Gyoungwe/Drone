import type { BotDetail, BotDraft, BotSummary } from "@drone/shared";
import { getPi } from "../../api";
import { useBotsStore } from "../../stores/bots";

/** V2 Bot 页 / 日程页可直接改的字段（其余如工作方案、定义里写的模型原样保留）。 */
export type BotPatch = Partial<
	Pick<
		BotDraft,
		| "name"
		| "description"
		| "prompt"
		| "tools"
		| "avatar"
		| "memory"
		| "enabled"
		| "memoryAccess"
		| "permission"
		| "mcpServers"
		| "skills"
		| "extensions"
		| "schedule"
	>
>;

/** 自带 = 只读原件（第一次修改时复制成同编号的用户版）；项目里带的只读；用户级可直接改。 */
export type BotEditability = "copy-on-write" | "editable" | "read-only";

export function botEditability(bot: Pick<BotSummary, "source">): BotEditability {
	if (bot.source === "builtin") return "copy-on-write";
	return bot.source === "user" ? "editable" : "read-only";
}

/** 详情 + 修改 → 保存草稿：带原编号，不在修改里的字段沿用详情（含定时任务、工作方案、模型、MCP / 技能 / 插件白名单）。 */
export function draftFromDetail(detail: BotDetail, patch: BotPatch): BotDraft {
	return {
		id: detail.id,
		name: detail.name,
		description: detail.description,
		prompt: detail.prompt,
		tools: [...detail.tools],
		...(detail.model ? { model: detail.model } : {}),
		...(detail.memory ? { memory: detail.memory } : {}),
		schedule: detail.schedule,
		...(detail.playbooks.length ? { playbooks: detail.playbooks } : {}),
		...(detail.avatar ? { avatar: detail.avatar } : {}),
		enabled: detail.enabled,
		memoryAccess: detail.memoryAccess,
		permission: detail.permission,
		...(detail.mcpServers ? { mcpServers: detail.mcpServers } : {}),
		...(detail.skills ? { skills: detail.skills } : {}),
		...(detail.extensions ? { extensions: detail.extensions } : {}),
		...patch,
	};
}

/**
 * 把修改写回定义文件：自带的先复制成用户版再改（之后「恢复默认」= 删掉用户版）；
 * 项目里带的不可改。保存后刷新名册并返回新详情。
 */
export async function saveBotPatch(
	detail: BotDetail,
	patch: BotPatch,
	cwd: string | null,
): Promise<BotDetail> {
	const mode = botEditability(detail);
	if (mode === "read-only") throw new Error("Project bots are read-only here; edit the file in the project.");
	const base = mode === "copy-on-write" ? await getPi().copyBuiltinBot(detail.id) : detail;
	const saved = await getPi().saveBot(draftFromDetail(base, patch));
	await useBotsStore.getState().load(cwd);
	return saved;
}

/** 恢复自带默认：删掉覆盖自带的用户版（只对 overridesBuiltin 的用户级定义可用）。 */
export async function restoreBuiltinBot(detail: BotDetail, cwd: string | null): Promise<void> {
	if (!detail.overridesBuiltin) return;
	await getPi().deleteBot(detail.id);
	await useBotsStore.getState().load(cwd);
}

/** 新建用户级 bot：宿主生成编号，正文是一份可直接改的 soul.md 起稿。 */
export async function createBot(
	input: { name: string; description: string; avatar: string; prompt: string },
	cwd: string | null,
): Promise<BotDetail> {
	const saved = await getPi().saveBot({
		name: input.name,
		description: input.description,
		prompt: input.prompt,
		tools: ["read", "grep", "find", "ls", "set_status", "contact_supervisor"],
		avatar: input.avatar,
		memory: "project",
	});
	await useBotsStore.getState().load(cwd);
	return saved;
}
