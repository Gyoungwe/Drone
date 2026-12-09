import type { BotCapabilityPatch, BotSummary } from "@drone/shared";
import type { BotRow } from "../../stores/bots";
import type { BotPatch } from "../bots/bot-actions";
import { botEditability } from "../bots/bot-actions";

/**
 * 一条能力怎么分配给 bot（后端语义见 shared/host-api/bots.ts）：
 * skill → `skills` 白名单；extension → `extensions` 白名单（第三方 Pi 插件，按包名）；
 * mcp → `mcpServers` 白名单；tools → `tools`（连接器是一组工具，其他是单个宿主工具）。
 */
export type Assignment =
	| { kind: "skill"; name: string }
	| { kind: "extension"; name: string }
	| { kind: "mcp"; name: string }
	| { kind: "tools"; tools: readonly string[] };

/** 判定点亮需要的全局名单：当前全部技能名、全部第三方插件包名、全部 MCP 服务名。 */
export interface AssignContext {
	skillNames: readonly string[];
	extensionNames: readonly string[];
	mcpNames: readonly string[];
}

export type LitSource = "main-all" | "auto" | "override" | "manual" | "none";

export interface RepoCoverage {
	readonly litCount: number;
	readonly total: number;
	readonly state: "all" | "partial" | "none";
}

type BotFields = Pick<
	BotSummary,
	| "main"
	| "skills"
	| "extensions"
	| "mcpServers"
	| "tools"
	| "autoSkills"
	| "hasCapabilityOverrides"
	| "removedSkills"
	| "removedExtensions"
	| "removedMcpServers"
> & {
	readonly source?: BotSummary["source"];
	readonly playbooks?: readonly string[];
};
type Allowlist = "skills" | "extensions";

const uniq = (names: readonly string[]) => [...new Set(names)];

/**
 * 技能与第三方插件有效列表（T913）：
 * - 主 bot 技能默认拥有全部已安装技能（main.md 中的 playbook 不是封闭白名单），仅扣除 `removedSkills`；
 * - 主 bot 扩展默认全量，若有 `removedExtensions` 则扣除，否则兼容显式 `extensions` 名单；
 * - 子 bot 技能 / 扩展由后端合并（内置基础 ∪ 自动领域匹配 ∪ 用户覆盖）后下发。
 */
function effectiveList(field: Allowlist, bot: BotFields, ctx: AssignContext): readonly string[] {
	if (bot.main) {
		if (field === "skills") {
			if (bot.source === "user" && bot.skills !== undefined && !bot.removedSkills?.length) {
				return bot.skills;
			}
			const removed = new Set(bot.removedSkills ?? []);
			return ctx.skillNames.filter((name) => !removed.has(name));
		}
		if (bot.removedExtensions?.length) {
			const removed = new Set(bot.removedExtensions);
			return ctx.extensionNames.filter((name) => !removed.has(name));
		}
		return bot.extensions ?? ctx.extensionNames;
	}
	const listed = bot[field];
	if (listed) return listed;
	return [];
}

type ListAssignment = Extract<Assignment, { kind: "skill" | "extension" }>;
const isListed = (assign: Assignment): assign is ListAssignment =>
	assign.kind === "skill" || assign.kind === "extension";
const fieldOf = (assign: ListAssignment): Allowlist => (assign.kind === "skill" ? "skills" : "extensions");

/** 不写或空 = 全部 MCP 服务（扣除 removedMcpServers）。 */
function effectiveMcp(bot: BotFields, ctx: AssignContext): readonly string[] {
	if (bot.mcpServers?.length) return bot.mcpServers;
	if (bot.removedMcpServers?.length) {
		const removed = new Set(bot.removedMcpServers);
		return ctx.mcpNames.filter((name) => !removed.has(name));
	}
	return ctx.mcpNames;
}

export function isLit(assign: Assignment, bot: BotFields, ctx: AssignContext): boolean {
	if (isListed(assign)) return effectiveList(fieldOf(assign), bot, ctx).includes(assign.name);
	if (assign.kind === "mcp") return effectiveMcp(bot, ctx).includes(assign.name);
	return assign.tools.some((tool) => bot.tools.includes(tool));
}

/** 返回该项能力对指定 bot 的点亮来源，用于悬停 tooltip 说明。 */
export function litSource(assign: Assignment, bot: BotFields, ctx: AssignContext): LitSource {
	const lit = isLit(assign, bot, ctx);
	if (!lit) return "none";
	if (bot.main && assign.kind === "skill") return "main-all";
	if (assign.kind === "skill" && bot.autoSkills?.includes(assign.name)) return "auto";
	if (assign.kind === "skill" && bot.playbooks?.includes(assign.name)) return "manual";
	if (bot.hasCapabilityOverrides) return "override";
	return "manual";
}

/** MCP 不能熄掉最后一个（写空名单 = 又回到全部开放）。 */
export function blocksUnlight(assign: Assignment, bot: BotFields, ctx: AssignContext): boolean {
	if (assign.kind !== "mcp") return false;
	const current = effectiveMcp(bot, ctx);
	return current.length === 1 && current[0] === assign.name;
}

/** 点亮 / 熄灭要写回定义的字段（用于用户级 Bot 或 tools 分配）。 */
export function assignmentPatch(
	assign: Assignment,
	detail: BotFields,
	light: boolean,
	ctx: AssignContext,
): BotPatch {
	if (isListed(assign)) {
		const field = fieldOf(assign);
		const current = effectiveList(field, detail, ctx);
		const next = light ? uniq([...current, assign.name]) : current.filter((n) => n !== assign.name);
		return field === "skills" ? { skills: next } : { extensions: next };
	}
	if (assign.kind === "mcp") {
		const current = effectiveMcp(detail, ctx);
		return {
			mcpServers: light ? uniq([...current, assign.name]) : current.filter((n) => n !== assign.name),
		};
	}
	const tools = light
		? uniq([...detail.tools, ...assign.tools])
		: detail.tools.filter((tool) => !assign.tools.includes(tool));
	return { tools };
}

/** 生成免复制增量补丁（仅用于 skill / extension / mcp，走 updateBotCapabilities）。 */
export function capabilityDeltaPatch(
	botId: string,
	assign: Exclude<Assignment, { kind: "tools" }>,
	light: boolean,
	cwd: string | null,
): BotCapabilityPatch {
	const base = { botId, ...(cwd ? { cwd } : {}) };
	if (assign.kind === "skill") {
		return light ? { ...base, addSkills: [assign.name] } : { ...base, removeSkills: [assign.name] };
	}
	if (assign.kind === "extension") {
		return light ? { ...base, addExtensions: [assign.name] } : { ...base, removeExtensions: [assign.name] };
	}
	return light ? { ...base, addMcpServers: [assign.name] } : { ...base, removeMcpServers: [assign.name] };
}

/** 可以出现在条上的 bot：已启用、主 bot 在前；技能与插件不给 scout。 */
export function stripBots(rows: readonly BotRow[], assign: Assignment): BotRow[] {
	return rows
		.filter((row) => row.bot.enabled && !(isListed(assign) && row.bot.id === "scout"))
		.sort((a, b) => Number(b.bot.main) - Number(a.bot.main));
}

export function canEdit(bot: Pick<BotSummary, "source">): boolean {
	return botEditability(bot) !== "read-only";
}

/** 「全部」：还有没点亮的可改 bot → 都点亮；否则全部熄灭（MCP 跳过会清空名单的那个）。 */
export function bulkTargets(
	rows: readonly BotRow[],
	assign: Assignment,
	ctx: AssignContext,
): { light: boolean; rows: BotRow[] } {
	const editable = stripBots(rows, assign).filter((row) => canEdit(row.bot));
	const unlit = editable.filter((row) => !isLit(assign, row.bot, ctx));
	if (unlit.length > 0) return { light: true, rows: unlit };
	return { light: false, rows: editable.filter((row) => !blocksUnlight(assign, row.bot, ctx)) };
}

export function allLit(rows: readonly BotRow[], assign: Assignment, ctx: AssignContext): boolean {
	const shown = stripBots(rows, assign);
	return shown.length > 0 && shown.every((row) => isLit(assign, row.bot, ctx));
}

/** 计算单个 Bot 对整个技能仓库的覆盖状态（全部 / 部分 / 未分配）。 */
export function repoCoverage(
	repoSkillNames: readonly string[],
	bot: BotFields,
	ctx: AssignContext,
): RepoCoverage {
	const names = uniq(repoSkillNames);
	const total = names.length;
	if (total === 0) return { litCount: 0, total: 0, state: "none" };
	let litCount = 0;
	for (const name of names) {
		if (isLit({ kind: "skill", name }, bot, ctx)) litCount += 1;
	}
	const state = litCount === total ? "all" : litCount > 0 ? "partial" : "none";
	return { litCount, total, state };
}

/** 计算单个 Bot 的整仓一键开关批量目标：整仓全亮则整仓熄灭，否则补全点亮剩余技能。 */
export function repoBulkTargets(
	repoSkillNames: readonly string[],
	bot: BotFields,
	ctx: AssignContext,
): { light: boolean; skillNames: string[] } {
	const names = uniq(repoSkillNames);
	const unlit = names.filter((name) => !isLit({ kind: "skill", name }, bot, ctx));
	if (unlit.length > 0) return { light: true, skillNames: unlit };
	return { light: false, skillNames: names };
}

/** 计算整仓对所有可用 Bot 的一键开关目标：任一可改 Bot 未全亮则全补齐，否则全部关闭。 */
export function repoBulkAllBotsTargets(
	repoSkillNames: readonly string[],
	rows: readonly BotRow[],
	ctx: AssignContext,
): { light: boolean; targets: Array<{ row: BotRow; skillNames: string[] }> } {
	const names = uniq(repoSkillNames);
	const editable = stripBots(rows, { kind: "skill", name: names[0] ?? "" }).filter((row) => canEdit(row.bot));
	const needLight = editable
		.map((row) => ({
			row,
			skillNames: names.filter((name) => !isLit({ kind: "skill", name }, row.bot, ctx)),
		}))
		.filter((item) => item.skillNames.length > 0);
	if (needLight.length > 0) return { light: true, targets: needLight };
	return { light: false, targets: editable.map((row) => ({ row, skillNames: names })) };
}
