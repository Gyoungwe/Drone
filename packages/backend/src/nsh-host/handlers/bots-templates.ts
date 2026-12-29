import type { BotDetail, BotScheduleEntry, BotSummary, DispatchEvent } from "@drone/shared";
import {
	type EnableScheduleTemplateInput,
	type EnableScheduleTemplateResult,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type ScheduleEntry,
	type ScheduleTemplate,
} from "../types";
import { saveBot } from "./bot-models";

const BOT_ID_ALIASES: Readonly<Record<string, string>> = {
	bee: "main",
	ant: "knowledge",
	beetle: "analysis",
	dragonfly: "literature",
	butterfly: "literature",
	mantis: "review",
};

export const WEEKLY_RSI_AUDIT_TEMPLATE_ID = "weekly-rsi-audit";

export const SCHEDULE_TEMPLATES: readonly ScheduleTemplate[] = Object.freeze([
	Object.freeze({
		id: WEEKLY_RSI_AUDIT_TEMPLATE_ID,
		botId: "review",
		title: "每周科研工作台进化巡检",
		description:
			"由只读审核助手每周回顾近 7 天会话失败记录、路由偏差与 Token 消耗，输出精简周报与最多 3 条待批改进建议。",
		task: "按照 weekly-rsi-audit 规程执行本周科研工作台只读巡检，总结高频失败、路由偏差与 Token 异常，最多输出 3 条隔离暂存改进建议，严禁静默修改配置、Skill 或记忆。",
		rhythm: "每周日 21:00",
		frequency: "weekly",
		weekdays: Object.freeze(["sun"] as const),
		time: "21:00",
		capabilities: Object.freeze({ exec: false, egress: false }),
		budgetSummary: "≤ 60K effective tokens / 3 分钟",
		safetyNote:
			"Zero Silent Mutation：固定绑定只读审核助手（exec=false, egress=false），所有建议隔离暂存，需你逐条审阅确认后才会生效。",
	}),
]);

/** Maps insect avatar aliases (e.g. `mantis` -> `review`, `bee` -> `main`) to canonical backend bot IDs. */
export function normalizeScheduleBotId(raw: string): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (!trimmed) return "";
	const lower = trimmed.toLowerCase();
	return Object.hasOwn(BOT_ID_ALIASES, lower) ? (BOT_ID_ALIASES[lower] ?? trimmed) : trimmed;
}

export function findScheduleTemplate(templateId: string): ScheduleTemplate | undefined {
	return SCHEDULE_TEMPLATES.find((tpl) => tpl.id === templateId);
}

export function isVerifiedReadOnlyReviewTemplate(template: ScheduleTemplate): boolean {
	const catalogMatch = findScheduleTemplate(template.id);
	return (
		catalogMatch !== undefined &&
		catalogMatch.botId === "review" &&
		template.botId === "review" &&
		catalogMatch.capabilities.exec === false &&
		catalogMatch.capabilities.egress === false &&
		template.capabilities.exec === false &&
		template.capabilities.egress === false
	);
}

const ALLOWED_ENABLE_TEMPLATE_KEYS = new Set(["templateId", "cwd", "enableBackground"]);
const READ_ONLY_REVIEW_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"bot_report",
	"evidence_validate_manifest",
	"evidence_validate_capsule",
	"evidence_validate_analysis_plan",
	"evidence_verify_replay",
	"bio_db",
	"citation_verify",
	"show_image",
	"provenance_graph_query",
	"experiment_ledger_read",
	"research_ledger_read",
	"slide_inspect",
]);

export function isVerifiedReadOnlyReviewBot(bot: BotDetail): boolean {
	if (bot.id !== "review") return false;
	if (!Array.isArray(bot.tools) || bot.tools.some((tool) => !READ_ONLY_REVIEW_TOOLS.has(tool))) {
		return false;
	}
	if (bot.permission !== undefined && bot.permission !== "ask") {
		return false;
	}
	if (
		bot.memoryAccess?.global !== "off" ||
		(bot.memoryAccess.project !== "read" && bot.memoryAccess.project !== "off")
	) {
		return false;
	}
	if (Array.isArray(bot.mcpServers) && bot.mcpServers.length > 0) return false;
	if (Array.isArray(bot.extensions) && bot.extensions.length > 0) return false;
	const calls = (bot as { calls?: unknown }).calls;
	if (Array.isArray(calls) && calls.length > 0) return false;
	return true;
}

function parseEnableTemplateInput(raw: unknown): EnableScheduleTemplateInput {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Template enable payload must be an object");
	const proto = Object.getPrototypeOf(raw);
	if (proto !== Object.prototype && proto !== null) {
		throw new NshHostError("INVALID_ARGS", "Template enable payload must be a plain object");
	}
	const record = raw as Record<string, unknown>;
	for (const key of Reflect.ownKeys(record)) {
		if (typeof key !== "string" || !ALLOWED_ENABLE_TEMPLATE_KEYS.has(key)) {
			throw new NshHostError("INVALID_ARGS", `Unsupported schedule template override field: ${String(key)}`);
		}
	}
	const rawTemplateId = Object.hasOwn(record, "templateId") ? record.templateId : undefined;
	const rawCwd = Object.hasOwn(record, "cwd") ? record.cwd : undefined;
	const rawEnableBg = Object.hasOwn(record, "enableBackground") ? record.enableBackground : undefined;
	const templateId = typeof rawTemplateId === "string" ? rawTemplateId.trim() : "";
	if (!templateId) throw new NshHostError("INVALID_ARGS", "Missing templateId");
	if (rawCwd !== undefined && typeof rawCwd !== "string")
		throw new NshHostError("INVALID_ARGS", "cwd must be a string");
	if (rawEnableBg !== undefined && typeof rawEnableBg !== "boolean")
		throw new NshHostError("INVALID_ARGS", "enableBackground must be a boolean");
	return {
		templateId,
		...(typeof rawCwd === "string" && rawCwd.trim() ? { cwd: rawCwd.trim() } : {}),
		...(rawEnableBg !== undefined ? { enableBackground: rawEnableBg } : {}),
	};
}

interface TemplateBotOps {
	readonly bots: () => NonNullable<NshHostContext["backend"]["bots"]>;
	readonly detail: (id: unknown) => Promise<BotDetail>;
	readonly list: () => Promise<Array<{ row: ScheduleEntry; index: number }>>;
}

type BuildSchedulesFn = (
	bot: BotSummary,
	events: readonly DispatchEvent[],
) => Promise<Array<{ row: ScheduleEntry; index: number }>>;

async function enableTemplate(
	ctx: NshHostContext,
	ops: TemplateBotOps,
	buildSchedules: BuildSchedulesFn,
	loadEvents: () => Promise<DispatchEvent[]>,
	raw: unknown,
): Promise<EnableScheduleTemplateResult> {
	const { templateId, cwd, enableBackground } = parseEnableTemplateInput(raw);
	const template = findScheduleTemplate(templateId);
	if (!template) throw new NshHostError("NOT_FOUND", `Unknown schedule template: ${templateId}`);
	const bots = ops.bots();
	const bot = await ops.detail(template.botId);
	if (bot.id !== template.botId) {
		throw new NshHostError("INVALID_ARGS", `Template bot mismatch: expected ${template.botId}`);
	}
	if (bot.approval === "pending") {
		throw new NshHostError("BOT_UNAPPROVED", "Review the bot before enabling a schedule template");
	}
	if (isVerifiedReadOnlyReviewTemplate(template) && !isVerifiedReadOnlyReviewBot(bot)) {
		throw new NshHostError("BOT_UNAPPROVED", "Review bot violates read-only template boundary");
	}
	const existingIdx = bot.schedule.findIndex((entry) => entry.name === template.title);
	let saved: BotDetail = bot;
	let targetIndex = existingIdx;
	let created = false;
	let mutated = false;
	if (existingIdx < 0) {
		const entry: BotScheduleEntry = {
			name: template.title,
			task: template.task,
			frequency: template.frequency,
			time: template.time,
			...(template.weekdays ? { weekdays: [...template.weekdays] } : {}),
			enabled: true,
		};
		saved = await saveBot(ctx, { ...bot, schedule: [...bot.schedule, entry] });
		targetIndex = saved.schedule.length - 1;
		created = true;
		mutated = true;
	} else if (!bot.schedule[existingIdx]?.enabled) {
		const schedule = bot.schedule.map((item, idx) =>
			idx === existingIdx ? { ...item, enabled: true } : item,
		);
		saved = await saveBot(ctx, { ...bot, schedule });
		mutated = true;
	}
	let approved = saved.approval !== "pending";
	if (
		mutated &&
		isVerifiedReadOnlyReviewTemplate(template) &&
		isVerifiedReadOnlyReviewBot(saved) &&
		saved.source !== "builtin" &&
		saved.digest &&
		typeof bots.approve === "function"
	) {
		const summary = await bots.approve({ id: saved.id, digest: saved.digest, ...(cwd ? { cwd } : {}) });
		approved = summary.approval !== "pending";
	}
	const bgCwd = cwd ?? ctx.defaultCwd;
	const bgStatus =
		enableBackground === true && ctx.backend.backgroundJobs?.setEnabled
			? await ctx.backend.backgroundJobs.setEnabled(bgCwd, true)
			: await ctx.backend.backgroundJobs?.getStatus?.(bgCwd);
	const rows = await buildSchedules(saved, await loadEvents());
	const schedule = rows[targetIndex]?.row ?? rows.find((r) => r.row.title === template.title)?.row;
	if (!schedule) throw new NshHostError("IO_ERROR", "Enabled schedule readback failed");
	return {
		templateId: template.id,
		schedule,
		created,
		approved,
		backgroundEnabled: Boolean(bgStatus?.enabled),
	};
}

export function createScheduleTemplateOps(
	ctx: NshHostContext,
	ops: TemplateBotOps,
	buildSchedules: BuildSchedulesFn,
	loadEvents: () => Promise<DispatchEvent[]>,
): Record<string, RpcHandler> {
	return {
		"ops.listScheduleTemplates": async (): Promise<ScheduleTemplate[]> => {
			const existing = ctx.backend.bots ? await ops.list().catch(() => []) : [];
			return SCHEDULE_TEMPLATES.map((tpl) => {
				const matched = existing.find((item) => item.row.botId === tpl.botId && item.row.title === tpl.title);
				return {
					...tpl,
					enabled: Boolean(matched?.row.enabled),
					...(matched ? { scheduleId: matched.row.id } : {}),
				};
			});
		},
		"ops.enableScheduleTemplate": (raw) => enableTemplate(ctx, ops, buildSchedules, loadEvents, raw),
	};
}
