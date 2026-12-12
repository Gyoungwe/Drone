import type { BotDetail, BotScheduleEntry, BotSummary, BotWeekday } from "@drone/shared";
import { nextDue, routineIds } from "../../dispatch/routines";
import { privateState } from "../state";
import {
	type BotSquadronMember,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type ScheduleEntry,
} from "../types";
import { botBindings, botSelection, modelRef, saveBot, storeBotModel } from "./bot-models";
import { modelCatalog } from "./models";

const days: BotWeekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const labels = "日一二三四五六";
function parseRhythm(rhythm: string): Pick<BotScheduleEntry, "frequency" | "time" | "weekdays"> {
	const match = /^(?:每天|每日|daily|每周([日一二三四五六]))\s+([01]\d|2[0-3]):([0-5]\d)$/.exec(rhythm);
	if (!match) throw new NshHostError("INVALID_ARGS", "Expected 每天 HH:mm or 每周一 HH:mm");
	const weekday = match[1] ? days[labels.indexOf(match[1])] : undefined;
	return {
		frequency: weekday ? "weekly" : "daily",
		time: `${match[2]}:${match[3]}`,
		weekdays: weekday ? [weekday] : undefined,
	};
}
function schedules(bot: BotSummary) {
	const ids = routineIds(bot.id, bot.schedule);
	return bot.schedule.map((entry, index) => {
		const due = entry.enabled ? nextDue(entry, Date.now()) : undefined;
		const freq =
			entry.frequency === "weekly"
				? `每周${entry.weekdays?.map((d) => labels[days.indexOf(d)]).join("")}`
				: entry.frequency === "daily"
					? "每天"
					: entry.frequency;
		const row: ScheduleEntry = {
			id: ids[index] ?? "",
			botId: bot.id,
			title: entry.name,
			rhythm: `${freq} ${entry.time}`,
			enabled: entry.enabled,
			nextRunAt: due ? new Date(due).toISOString() : "",
		};
		return { row, index };
	});
}
function botOperations(ctx: NshHostContext) {
	const bots = () => {
		if (!ctx.backend.bots) throw new NshHostError("SERVICE_UNAVAILABLE", "No bot service");
		return ctx.backend.bots;
	};
	const notes = privateState<Record<string, string>>(ctx, "bot-notes", () => ({}));
	async function members() {
		const [memory, models, bindings] = await Promise.all([
			notes.read(),
			modelCatalog(ctx).listModels(),
			botBindings(ctx),
		]);
		return (bot: BotSummary): BotSquadronMember => ({
			...botSelection(bot, bindings, models),
			id: bot.id,
			nameZh: bot.name,
			nameEn: bot.name,
			role: bot.description,
			status: "idle",
			progressText: "",
			memoryContent: memory[bot.id],
		});
	}
	async function detail(id: unknown) {
		const bot = await bots().get({ id: String(id) });
		if (!bot) throw new NshHostError("NOT_FOUND", "Unknown bot");
		return bot;
	}
	// saveBot confirms the whole definition; only reviewed bots may be edited here.
	const save = (b: BotDetail) => {
		if (b.approval === "pending")
			throw new NshHostError("BOT_UNAPPROVED", "Review the bot before editing it");
		return saveBot(ctx, b);
	};
	const list = async () => (await bots().list({})).flatMap(schedules);
	async function find(id: unknown) {
		const found = (await list()).find((s) => s.row.id === id);
		if (!found) throw new NshHostError("NOT_FOUND", "Unknown routine");
		const bot = await detail(found.row.botId);
		if (schedules(bot)[found.index]?.row.id !== id) throw new NshHostError("CONFLICT", "Routine changed");
		return { ...found, bot };
	}
	return { bots, notes, members, detail, save, list, find };
}
export function createBotOps(ctx: NshHostContext): Record<string, RpcHandler> {
	const { bots, notes, members, detail, save, list, find } = botOperations(ctx);

	return {
		"ops.listBots": async () => {
			return (await bots().list({})).map(await members());
		},
		"ops.setBotModel": async (id, ref) => {
			const bot = await detail(id);
			if (
				ref !== null &&
				(typeof ref !== "string" ||
					!(await modelCatalog(ctx).listModels()).some((m) => m.enabled && modelRef(m) === ref))
			)
				throw new NshHostError("MODEL_NOT_ENABLED", "Select an enabled provider/model in Model Settings");
			await storeBotModel(ctx, bot, ref);
		},
		"ops.updateBotDoc": async (id, kind, text) => {
			const b = await detail(id);
			if (typeof text !== "string" || !["soul", "memory"].includes(String(kind)))
				throw new NshHostError("INVALID_ARGS", "Invalid bot document");
			if (kind === "memory") await notes.update((rows) => ({ ...rows, [b.id]: text }));
			else await save({ ...b, prompt: text });
			const updated = await detail(id);
			return { ...(await members())(updated), soulContent: updated.prompt };
		},
		"ops.listSchedules": async () => (await list()).map((s) => s.row),
		"ops.createSchedule": async (raw) => {
			const { botId, title, rhythm } = raw as ScheduleEntry;
			const bot = await detail(botId);
			if (!title?.trim()) throw new NshHostError("INVALID_ARGS", "Missing title");
			const schedule = [...bot.schedule, { name: title, task: title, enabled: true, ...parseRhythm(rhythm) }];
			return schedules(await save({ ...bot, schedule })).at(-1)?.row;
		},
		"ops.updateSchedule": async (id, raw) => {
			const { bot, index } = await find(id);
			const patch = raw as Partial<ScheduleEntry>;
			const schedule = bot.schedule.map((e, i) =>
				i === index
					? {
							...e,
							name: patch.title ?? e.name,
							enabled: patch.enabled ?? e.enabled,
							...(patch.rhythm ? parseRhythm(patch.rhythm) : {}),
						}
					: e,
			);
			return schedules(await save({ ...bot, schedule }))[index]?.row;
		},
		"ops.triggerScheduleNow": async (id) => {
			const { bot, index, row } = await find(id);
			if (bot.approval === "pending")
				throw new NshHostError("BOT_UNAPPROVED", "Review the bot before triggering its schedule");
			const dispatch = bots().dispatch;
			if (!dispatch) throw new NshHostError("SERVICE_UNAVAILABLE", "No dispatcher");
			await dispatch.runRoutineNow({ botId: bot.id, index });
			return row;
		},
		"ops.deleteSchedule": async (id) => {
			const { bot, index } = await find(id);
			await save({ ...bot, schedule: bot.schedule.filter((_, i) => i !== index) });
		},
	};
}
