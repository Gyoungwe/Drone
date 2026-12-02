import type { BotSummary } from "@drone/shared";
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

type BotFields = Pick<BotSummary, "main" | "skills" | "extensions" | "mcpServers" | "tools">;
type Allowlist = "skills" | "extensions";

const uniq = (names: readonly string[]) => [...new Set(names)];

/** 技能与第三方插件同一语义：主 bot 不写 = 全部；子 bot 不写或空 = 没有；写了就是名单本身。 */
function effectiveList(field: Allowlist, bot: BotFields, ctx: AssignContext): readonly string[] {
	const listed = bot[field];
	if (listed) return listed;
	if (!bot.main) return [];
	return field === "skills" ? ctx.skillNames : ctx.extensionNames;
}

type ListAssignment = Extract<Assignment, { kind: "skill" | "extension" }>;
const isListed = (assign: Assignment): assign is ListAssignment =>
	assign.kind === "skill" || assign.kind === "extension";
const fieldOf = (assign: ListAssignment): Allowlist => (assign.kind === "skill" ? "skills" : "extensions");

/** 不写或空 = 全部 MCP 服务。 */
function effectiveMcp(bot: BotFields, ctx: AssignContext): readonly string[] {
	return bot.mcpServers?.length ? bot.mcpServers : ctx.mcpNames;
}

export function isLit(assign: Assignment, bot: BotFields, ctx: AssignContext): boolean {
	if (isListed(assign)) return effectiveList(fieldOf(assign), bot, ctx).includes(assign.name);
	if (assign.kind === "mcp") return effectiveMcp(bot, ctx).includes(assign.name);
	return assign.tools.some((tool) => bot.tools.includes(tool));
}

/** MCP 不能熄掉最后一个（写空名单 = 又回到全部开放）。 */
export function blocksUnlight(assign: Assignment, bot: BotFields, ctx: AssignContext): boolean {
	if (assign.kind !== "mcp") return false;
	const current = effectiveMcp(bot, ctx);
	return current.length === 1 && current[0] === assign.name;
}

/** 点亮 / 熄灭要写回定义的字段（只给变化的那一个字段）。 */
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
