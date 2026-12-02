import { isAbsolute } from "node:path";
import {
	BOT_INTERVAL_HOURS,
	BOT_WEEKDAYS,
	type BotApproval,
	type BotIssue,
	type BotIssueCode,
	type BotMemoryAccess,
	type BotMemoryLayer,
	type BotMemoryMode,
	type BotPermission,
	type BotScheduleEntry,
	type BotState,
	type BotWeekday,
	DEFAULT_BOT_MEMORY_ACCESS,
} from "@drone/shared";
import { parseFrontmatter } from "../session-engine/sdk";
import { BOT_ID_PATTERN, SCOUT_BOT_ID } from "./identity";
import {
	type LegacyHeader,
	legacyDefinitionFields,
	parseLegacyScalar,
	readLegacyHeader,
} from "./legacy-format";

/** 定义文件里 bot 模式新增的字段（全部可选；只解析不执行的三项见 memory / schedule / playbooks）。 */
export interface BotFields {
	id?: string;
	memory?: BotMemoryLayer;
	schedule?: BotScheduleEntry[];
	playbooks?: string[];
	avatar?: string;
	/** 草稿（`draft: true`）：名册照常列出，但不可派发，也不进现有的子智能体列表。 */
	draft?: boolean;
	/** `enabled: false`：留在名册里，但不可派发、定时任务不触发（主 bot 不能停用）。缺省启用。 */
	enabled?: boolean;
	/** 两层记忆的开放程度；文件里缺的键按 readwrite 补齐。缺省两层都可读写。 */
	memoryAccess?: BotMemoryAccess;
	/** `permission: full`：子会话的工具确认自动通过（不可逆 / 只记本会话的与 bot 定义确认除外）。缺省 ask。 */
	permission?: BotPermission;
	/** `skills: [a, b]`：子会话只拿到这些技能（缺省或空列表 = 不给技能）；主 bot 写了就只留这些（缺省 = 全部）。未知名字保留。 */
	skills?: string[];
	/** `extensions: [pkg]`：第三方 Pi 插件白名单（子会话缺省或空 = 不加载；主 bot 缺省 = 全部）。第一方插件不受管。 */
	extensions?: string[];
}

/** 名册加载后每份定义的身份与状态（ready 之外都不可派发）。 */
export interface BotMeta extends BotFields {
	id: string;
	state: BotState;
	issues: BotIssue[];
	approval: BotApproval;
	digest?: string;
	/** 磁盘提示：这份内容以前被确认过（只在确认窗里提示，不免除确认）。 */
	confirmedBefore: boolean;
	/** 主 bot（id main）：主会话读它，不作为子智能体派发。 */
	main: boolean;
	overridesBuiltin: boolean;
	/** 编号由宿主按文件名推导（文件里没写 `id:` 的旧定义）；写在文件里的编号没有这个标记。 */
	idDerived?: true;
}

/** 解析结果里与旧格式共有的字段（语义与旧逐行解析器一致）。 */
export interface ParsedLegacyFields {
	name: string;
	description: string;
	tools: string[];
	model?: string;
	mcpAccess?: "none" | "read-local";
	mcpServers?: string[];
	systemPrompt: string;
}

export interface ParsedBotFile {
	fields?: ParsedLegacyFields & BotFields;
	issues: BotIssue[];
}

export function botIssue(code: BotIssueCode, params?: Record<string, string | number>): BotIssue {
	return params ? { code, params } : { code };
}

/** 解析后的启用状态：主 bot 总是启用。 */
export const botEnabled = (bot: Pick<BotMeta, "enabled" | "main"> | undefined): boolean =>
	!bot || bot.main || bot.enabled !== false;
export const botMemoryAccess = (bot: Pick<BotFields, "memoryAccess"> | undefined): BotMemoryAccess =>
	bot?.memoryAccess ?? DEFAULT_BOT_MEMORY_ACCESS;
export const botPermission = (bot: Pick<BotFields, "permission"> | undefined): BotPermission =>
	bot?.permission ?? "ask";

const MEMORY_MODES: readonly BotMemoryMode[] = ["off", "read", "readwrite"];
const memoryMode = (value: unknown): BotMemoryMode | undefined =>
	MEMORY_MODES.find((mode) => mode === value) ?? (value === undefined ? "readwrite" : undefined);

/** `memoryAccess: { global: read, project: off }`：每个键可缺（= readwrite），其余键或值都算写错。 */
function memoryAccessOf(value: unknown): BotMemoryAccess | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const map = value as Record<string, unknown>;
	if (Object.keys(map).some((key) => key !== "global" && key !== "project")) return undefined;
	const global = memoryMode(map.global);
	const project = memoryMode(map.project);
	return global && project ? { global, project } : undefined;
}

/** 只留白名单里的技能（白名单里未知的名字不影响）。 */
export function allowedSkills<S extends { name: string }>(
	skills: readonly S[],
	allow: readonly string[],
): S[] {
	const names = new Set(allow);
	return skills.filter((skill) => names.has(skill.name));
}

/** enabled / memoryAccess / permission / skills / extensions 五项（写错一律报 field-type）。 */
function accessFields(frontmatter: Record<string, unknown>, issues: BotIssue[]): BotFields {
	const fields: BotFields = {};
	if (frontmatter.enabled !== undefined) {
		if (typeof frontmatter.enabled === "boolean") fields.enabled = frontmatter.enabled;
		else issues.push(botIssue("field-type", { field: "enabled", expected: "boolean" }));
	}
	if (frontmatter.memoryAccess !== undefined) {
		const access = memoryAccessOf(frontmatter.memoryAccess);
		if (access) fields.memoryAccess = access;
		else
			issues.push(
				botIssue("field-type", {
					field: "memoryAccess",
					expected: "{ global, project }: off | read | readwrite",
				}),
			);
	}
	if (frontmatter.permission !== undefined) {
		if (frontmatter.permission === "ask" || frontmatter.permission === "full")
			fields.permission = frontmatter.permission;
		else issues.push(botIssue("field-type", { field: "permission", expected: "ask | full" }));
	}
	if (frontmatter.skills !== undefined) {
		const skills = listOf(frontmatter.skills);
		if (skills) fields.skills = [...new Set(skills)];
		else issues.push(botIssue("field-type", { field: "skills", expected: "list" }));
	}
	if (frontmatter.extensions !== undefined) {
		const extensions = listOf(frontmatter.extensions);
		if (extensions) fields.extensions = [...new Set(extensions)];
		else issues.push(botIssue("field-type", { field: "extensions", expected: "list" }));
	}
	return fields;
}

function scalarText(value: unknown): string | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value === "string") return value.trim();
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return undefined;
}

/** 列表字段：数组或旧写法「a, b」/「[a, b]」单行字符串。 */
function listOf(value: unknown): string[] | undefined {
	if (Array.isArray(value)) {
		const items = value.map(scalarText);
		return items.every((item) => item !== undefined)
			? items.filter((item): item is string => !!item)
			: undefined;
	}
	const text = scalarText(value);
	if (text === undefined) return undefined;
	const inner = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
	return inner
		.split(",")
		.map((item) =>
			item
				.trim()
				.replace(/^(["'])(.*)\1$/, "$2")
				.trim(),
		)
		.filter(Boolean);
}

function validateSchedule(value: unknown, issues: BotIssue[]): BotScheduleEntry[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value)) {
		issues.push(botIssue("field-type", { field: "schedule", expected: "list" }));
		return undefined;
	}
	const entries: BotScheduleEntry[] = [];
	value.forEach((raw, index) => {
		const entry = scheduleEntry(raw);
		if (typeof entry === "string") issues.push(botIssue("schedule-invalid", { index, field: entry }));
		else entries.push(entry);
	});
	return entries;
}

/** 一条定期任务；无效时返回出错的字段名。 */
function scheduleEntry(raw: unknown): BotScheduleEntry | string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "entry";
	const item = raw as Record<string, unknown>;
	const name = scalarText(item.name);
	const task = scalarText(item.task);
	if (!name) return "name";
	if (!task) return "task";
	const frequency = item.frequency;
	if (frequency !== "daily" && frequency !== "weekly" && frequency !== "hourly" && frequency !== "monthly")
		return "frequency";
	const time = scalarText(item.time);
	if (!time || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return "time";
	const enabled = item.enabled === undefined ? true : item.enabled;
	if (typeof enabled !== "boolean") return "enabled";
	const entry: BotScheduleEntry = { name, task, frequency, time, enabled };
	if (item.project !== undefined) {
		const project = scalarText(item.project);
		if (!project || !isAbsolute(project) || project.length > 1000) return "project";
		entry.project = project;
	}
	if (item.catchUp !== undefined) {
		if (typeof item.catchUp !== "boolean") return "catchUp";
		entry.catchUp = item.catchUp;
	}
	if (frequency === "weekly") {
		const days = listOf(item.weekdays);
		if (!days?.length || !days.every((day) => (BOT_WEEKDAYS as readonly string[]).includes(day)))
			return "weekdays";
		entry.weekdays = [...new Set(days)] as BotWeekday[];
	}
	if (frequency === "hourly") {
		const hours = BOT_INTERVAL_HOURS.find((candidate) => candidate === item.everyHours);
		if (hours === undefined) return "everyHours";
		entry.everyHours = hours;
	}
	if (frequency === "monthly") {
		const day = item.monthDay;
		if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 31) return "monthDay";
		entry.monthDay = day;
	}
	return entry;
}

function botFields(frontmatter: Record<string, unknown>, issues: BotIssue[]): BotFields {
	const fields: BotFields = {};
	if (frontmatter.id !== undefined) {
		const id = scalarText(frontmatter.id);
		if (id && BOT_ID_PATTERN.test(id)) fields.id = id;
		else issues.push(botIssue("id-invalid", { value: String(frontmatter.id) }));
	}
	if (frontmatter.memory !== undefined) {
		if (frontmatter.memory === "project" || frontmatter.memory === "global")
			fields.memory = frontmatter.memory;
		else issues.push(botIssue("memory-invalid", { value: String(frontmatter.memory) }));
	}
	const schedule = validateSchedule(frontmatter.schedule, issues);
	if (schedule) fields.schedule = schedule;
	if (frontmatter.playbooks !== undefined) {
		const playbooks = listOf(frontmatter.playbooks);
		if (playbooks) fields.playbooks = playbooks;
		else issues.push(botIssue("playbooks-invalid"));
	}
	const avatar = scalarText(frontmatter.avatar);
	if (avatar) fields.avatar = avatar;
	if (frontmatter.draft !== undefined) {
		if (typeof frontmatter.draft === "boolean") fields.draft = frontmatter.draft;
		else issues.push(botIssue("field-type", { field: "draft", expected: "boolean" }));
	}
	return { ...fields, ...accessFields(frontmatter, issues) };
}

function legacyFields(frontmatter: Record<string, unknown>, body: string): ParsedLegacyFields | undefined {
	const name = scalarText(frontmatter.name);
	if (!name) return undefined;
	const mcp = scalarText(frontmatter.mcp);
	const mcpServers = listOf(frontmatter.mcpServers ?? frontmatter["mcp-servers"]);
	return {
		name,
		description: scalarText(frontmatter.description) ?? "",
		tools: "tools" in frontmatter ? (listOf(frontmatter.tools ?? "") ?? []) : ["read"],
		model: scalarText(frontmatter.model) || undefined,
		mcpAccess: mcp === "none" || mcp === "read-local" ? mcp : undefined,
		...(mcpServers?.length ? { mcpServers } : {}),
		systemPrompt: body.trim(),
	};
}

function yamlFrontmatter(
	content: string,
): { frontmatter: Record<string, unknown>; body: string } | { error: string } | undefined {
	if (!content.replace(/^﻿/, "").startsWith("---")) return undefined;
	try {
		const parsed = parseFrontmatter<Record<string, unknown>>(content);
		if (!parsed.frontmatter || typeof parsed.frontmatter !== "object" || Array.isArray(parsed.frontmatter))
			return { error: "frontmatter is not a mapping" };
		return { frontmatter: parsed.frontmatter, body: parsed.body };
	} catch (error) {
		return {
			error: error instanceof Error ? error.message.split("\n")[0] || "invalid YAML" : "invalid YAML",
		};
	}
}

/** 宿主写出的定义总带有效 `id:`；只有这种文件整份按 YAML 读。`scout` 是宿主保留的，文件里写了也不算。 */
function declaredId(header: LegacyHeader | undefined): string | undefined {
	const raw = header?.metadata.get("id");
	const id = raw === undefined ? undefined : parseLegacyScalar(raw);
	return id && id !== SCOUT_BOT_ID && BOT_ID_PATTERN.test(id) ? id : undefined;
}

function parseYamlDocument(content: string): ParsedBotFile {
	const yaml = yamlFrontmatter(content);
	if (!yaml) return { issues: [botIssue("frontmatter-missing")] };
	if ("error" in yaml) return { issues: [botIssue("yaml-invalid", { detail: yaml.error.slice(0, 200) })] };
	const issues: BotIssue[] = [];
	const base = legacyFields(yaml.frontmatter, yaml.body);
	if (!base) return { issues: [botIssue("name-missing")] };
	if (yaml.frontmatter.tools !== undefined && listOf(yaml.frontmatter.tools) === undefined)
		issues.push(botIssue("field-type", { field: "tools", expected: "list" }));
	return { fields: { ...base, ...botFields(yaml.frontmatter, issues) }, issues };
}

/**
 * 解析一份定义文件。
 * - 头里有有效 `id:`（宿主写出的定义）：整份按标准 YAML 读。
 * - 其余（存量的旧文件，含 `id:` 为空或不合格式的）：只按旧逐行规则读旧字段，与升级前逐字段相同；
 *   与新字段同名的键（memory、schedule、draft…）照旧当未知键忽略，不解析、不校验、不报错。
 * 有 id 的文件新字段写错时带上稳定错误码，调用方据此标记「这份定义有错」、不可派发。
 */
export function parseBotFile(content: string): ParsedBotFile {
	const header = readLegacyHeader(content);
	if (declaredId(header)) return parseYamlDocument(content);
	if (!header) return { issues: [botIssue("frontmatter-missing")] };
	const legacy = legacyDefinitionFields(header);
	if (!legacy) return { issues: [botIssue("name-missing")] };
	// Old files keep exactly their old meaning: keys that share a name with new fields stay unknown keys.
	return { fields: legacy, issues: [] };
}
