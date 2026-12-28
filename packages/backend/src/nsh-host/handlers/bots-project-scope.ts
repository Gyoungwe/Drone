import type {
	BotDetail,
	BotScheduleEntry,
	BotSummary,
	CatchUpItem,
	DispatchEvent,
	HandoffRecord,
	BotRunRecord as SharedBotRunRecord,
} from "@drone/shared";
import { filterByProjectDir } from "../../project/project-path";
import { type BotSquadronMember, NshHostError, type OpsProjectFilter } from "../types";
import { botSelection, resolveBotAvatar } from "./bot-models";
import {
	hydrateBotHandoffs,
	hydrateBotRuns,
	hydrateScheduleRuns,
	MAX_HISTORY_ITEMS,
	type ParsedRhythm,
	parseRhythm,
	resolveBotStatus,
} from "./bots-helpers";
import type { modelCatalog } from "./models";

export function applyRhythm(entry: BotScheduleEntry, rhythm: ParsedRhythm): BotScheduleEntry {
	const { weekdays: _w, everyHours: _h, monthDay: _m, ...rest } = entry;
	return {
		...rest,
		frequency: rhythm.frequency,
		time: rhythm.time,
		...(rhythm.weekdays ? { weekdays: rhythm.weekdays } : {}),
		...(rhythm.everyHours !== undefined ? { everyHours: rhythm.everyHours } : {}),
		...(rhythm.monthDay !== undefined ? { monthDay: rhythm.monthDay } : {}),
	};
}

export interface BotProjectFilter {
	readonly hasFilter: boolean;
	readonly projectDir: string;
}

export function parseSchedulePatch(raw: unknown) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Schedule update payload must be an object");
	const patch = raw as { title?: unknown; task?: unknown; rhythm?: unknown; enabled?: unknown };
	if (patch.title !== undefined && (typeof patch.title !== "string" || !patch.title.trim()))
		throw new NshHostError("INVALID_ARGS", "Schedule title cannot be empty");
	if (patch.task !== undefined && typeof patch.task !== "string")
		throw new NshHostError("INVALID_ARGS", "Schedule task must be a string");
	if (patch.enabled !== undefined && typeof patch.enabled !== "boolean")
		throw new NshHostError("INVALID_ARGS", "Schedule enabled flag must be a boolean");
	const parsed = patch.rhythm !== undefined ? parseRhythm(String(patch.rhythm)) : undefined;
	return {
		title: typeof patch.title === "string" ? patch.title.trim() : undefined,
		task: typeof patch.task === "string" ? patch.task.trim() : undefined,
		enabled: typeof patch.enabled === "boolean" ? patch.enabled : undefined,
		parsed,
	};
}

export function parseBotProjectFilter(raw: unknown): BotProjectFilter {
	if (raw === undefined || raw === null) return { hasFilter: false, projectDir: "" };
	if (typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid project filter");
	const filter = raw as OpsProjectFilter;
	if (filter.projectDir === undefined) return { hasFilter: false, projectDir: "" };
	if (typeof filter.projectDir !== "string")
		throw new NshHostError("INVALID_ARGS", "Invalid projectDir filter");
	return { hasFilter: true, projectDir: filter.projectDir.trim() };
}

export async function scopedScheduleRuns(
	events: readonly DispatchEvent[],
	botId: string,
	routineId: string,
	routineName: string,
	filter?: BotProjectFilter,
) {
	const limit = filter?.hasFilter ? Number.POSITIVE_INFINITY : MAX_HISTORY_ITEMS;
	const rawRuns = hydrateScheduleRuns(events, botId, routineId, routineName, limit);
	return filter?.hasFilter
		? (await filterByProjectDir(rawRuns, filter.projectDir, (r) => r.projectDir)).slice(0, MAX_HISTORY_ITEMS)
		: rawRuns;
}

export async function buildBotMemberRow(
	bot: BotSummary,
	detail: BotDetail | null | undefined,
	memory: string,
	rawRunsInput: readonly SharedBotRunRecord[],
	events: readonly DispatchEvent[],
	uniqueHandoffs: readonly HandoffRecord[],
	nameById: ReadonlyMap<string, string>,
	filteredWaiting: readonly CatchUpItem[],
	bindings: Awaited<ReturnType<typeof import("./bot-models").botBindings>>,
	models: Awaited<ReturnType<ReturnType<typeof modelCatalog>["listModels"]>>,
	filter?: BotProjectFilter,
): Promise<BotSquadronMember> {
	const hasFilter = Boolean(filter?.hasFilter);
	const targetProject = filter?.projectDir ?? "";
	const rawRuns = hydrateBotRuns(
		rawRunsInput,
		events,
		bot.id,
		bot.name,
		hasFilter ? Number.POSITIVE_INFINITY : MAX_HISTORY_ITEMS,
	);
	const recentRuns = hasFilter
		? (await filterByProjectDir(rawRuns, targetProject, (r) => r.projectDir)).slice(0, MAX_HISTORY_ITEMS)
		: rawRuns;
	const hydrated = hydrateBotHandoffs(
		uniqueHandoffs,
		bot.id,
		nameById,
		hasFilter ? Number.POSITIVE_INFINITY : MAX_HISTORY_ITEMS,
	);
	const handoffs = hasFilter
		? (await filterByProjectDir(hydrated.handoffs, targetProject, (h) => h.projectDir)).slice(
				0,
				MAX_HISTORY_ITEMS,
			)
		: hydrated.handoffs;
	const latest = handoffs[0];
	const handoffSummary = latest
		? `${latest.peerName} · ${(latest.summary || latest.title).slice(0, 140)}`
		: undefined;
	const { status, progressText } = resolveBotStatus(bot, recentRuns, handoffs, filteredWaiting);
	return {
		...botSelection(bot, bindings, models),
		id: bot.id,
		nameZh: bot.name,
		nameEn: bot.name,
		role: bot.description,
		avatar: resolveBotAvatar(bot, bindings.avatarOverrides),
		isBuiltin: bot.source === "builtin",
		status,
		progressText,
		...(handoffSummary ? { handoffSummary } : {}),
		soulContent: detail?.prompt ?? "",
		memoryContent: memory,
		recentRuns,
		handoffs,
	};
}
