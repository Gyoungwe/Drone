import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BotDetail, BotScheduleEntry, BotSummary, DispatchEvent } from "@drone/shared";
import { atomicWriteFile } from "../../atomic-write";
import { BOT_ID_PATTERN, userBotsDir } from "../../bots/catalog";
import { nextDue, routineIds } from "../../dispatch/routines";
import {
	type BotSquadronMember,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type ScheduleEntry,
} from "../types";
import { botBindings, botSelection, modelRef, saveBot, storeBotModel } from "./bot-models";
import {
	formatRhythm,
	hydrateBotHandoffs,
	hydrateBotRuns,
	hydrateScheduleRuns,
	type ParsedRhythm,
	parseRhythm,
	resolveBotStatus,
} from "./bots-helpers";
import { modelCatalog } from "./models";

export const MAX_BOT_DOC_BYTES = 256 * 1024;
const WINDOWS_RESERVED_BOT_ID = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

function assertValidDocText(text: unknown): string {
	if (typeof text !== "string") throw new NshHostError("INVALID_ARGS", "Bot document must be a string");
	if (Buffer.byteLength(text, "utf8") > MAX_BOT_DOC_BYTES)
		throw new NshHostError("INVALID_ARGS", "Bot document exceeds 256 KiB limit");
	return text;
}

function resolveBotMemoryPaths(agentDir: string, botId: string) {
	if (!BOT_ID_PATTERN.test(botId) || WINDOWS_RESERVED_BOT_ID.test(botId))
		throw new NshHostError("INVALID_ARGS", "Invalid bot id");
	const baseDir = resolve(agentDir);
	const agentsRoot = resolve(userBotsDir(baseDir));
	const botDir = resolve(agentsRoot, botId);
	const filePath = resolve(botDir, "MEMORY.md");
	const rel = relative(agentsRoot, filePath);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
		throw new NshHostError("INVALID_PATH", "Bot memory path escapes agents directory");
	return { botId, agentsRoot, botDir, dirs: [baseDir, agentsRoot, botDir] as const, filePath };
}

type MemoryPathSet = ReturnType<typeof resolveBotMemoryPaths>;

async function lstatOrNull(target: string) {
	return lstat(target).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw new NshHostError("IO_ERROR", `Failed to inspect bot memory path: ${error.message}`);
	});
}

async function assertSafeMemoryChain(paths: MemoryPathSet): Promise<void> {
	for (const dir of paths.dirs) {
		const info = await lstatOrNull(dir);
		if (!info) continue;
		if (info.isSymbolicLink() || !info.isDirectory())
			throw new NshHostError("INVALID_PATH", "Symlink or non-directory not allowed for bot MEMORY.md");
	}
	const leaf = await lstatOrNull(paths.filePath);
	if (leaf && (leaf.isSymbolicLink() || !leaf.isFile()))
		throw new NshHostError("INVALID_PATH", "Bot MEMORY.md must be a regular file");
	const realRoot = await realpath(paths.agentsRoot).catch(() => null);
	if (!realRoot) return;
	for (const [target, expectedRel] of [
		[paths.botDir, paths.botId],
		[paths.filePath, join(paths.botId, "MEMORY.md")],
	] as const) {
		const realTarget = await realpath(target).catch(() => null);
		if (realTarget && relative(realRoot, realTarget) !== expectedRel)
			throw new NshHostError("INVALID_PATH", "Bot memory path escapes agents directory");
	}
}

async function readRegularNoFollow(paths: MemoryPathSet, allowMissing: boolean): Promise<string> {
	const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(paths.filePath, flags);
		const info = await handle.stat();
		if (!info.isFile()) throw new NshHostError("INVALID_PATH", "Bot MEMORY.md must be a regular file");
		if (info.size > MAX_BOT_DOC_BYTES)
			throw new NshHostError("INVALID_ARGS", "Bot document exceeds 256 KiB limit");
		if (!fsConstants.O_NOFOLLOW) await assertSafeMemoryChain(paths);
		const chunks: Buffer[] = [];
		let total = 0;
		const step = Math.min(Math.max(info.size, 4096), 65_536);
		while (total <= MAX_BOT_DOC_BYTES) {
			const slice = Buffer.allocUnsafe(Math.min(step, MAX_BOT_DOC_BYTES + 1 - total));
			const { bytesRead } = await handle.read(slice, 0, slice.length, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > MAX_BOT_DOC_BYTES)
				throw new NshHostError("INVALID_ARGS", "Bot document exceeds 256 KiB limit");
			chunks.push(slice.subarray(0, bytesRead));
		}
		return Buffer.concat(chunks, total).toString("utf8");
	} catch (error) {
		if (error instanceof NshHostError) throw error;
		const code = (error as NodeJS.ErrnoException)?.code;
		if (allowMissing && code === "ENOENT") return "";
		if (code === "ELOOP" || code === "EMLINK" || code === "EISDIR" || code === "ENOTDIR")
			throw new NshHostError("INVALID_PATH", "Symlink or non-file not allowed for bot MEMORY.md");
		throw new NshHostError(
			"IO_ERROR",
			`Failed to read bot MEMORY.md: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function readBotMemory(agentDir: string, botId: string): Promise<string> {
	const paths = resolveBotMemoryPaths(agentDir, botId);
	await assertSafeMemoryChain(paths);
	return readRegularNoFollow(paths, true);
}

async function writeBotMemory(agentDir: string, botId: string, text: string): Promise<void> {
	const content = assertValidDocText(text);
	const paths = resolveBotMemoryPaths(agentDir, botId);
	await assertSafeMemoryChain(paths);
	try {
		await atomicWriteFile(paths.filePath, content, {
			mode: 0o600,
			dirMode: 0o700,
			beforeCommit: () => assertSafeMemoryChain(paths),
		});
		await assertSafeMemoryChain(paths);
		if ((await readRegularNoFollow(paths, false)) !== content)
			throw new NshHostError("IO_ERROR", "Bot MEMORY.md verification failed");
	} catch (error) {
		if (error instanceof NshHostError) throw error;
		throw new NshHostError(
			"IO_ERROR",
			`Failed to write bot MEMORY.md: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function applyRhythm(entry: BotScheduleEntry, rhythm: ParsedRhythm): BotScheduleEntry {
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

function schedules(bot: BotSummary, events: readonly DispatchEvent[]) {
	const ids = routineIds(bot.id, bot.schedule);
	return bot.schedule.map((entry, index) => {
		const id = ids[index] ?? "";
		const due = entry.enabled ? nextDue(entry, Date.now()) : undefined;
		const recentRuns = hydrateScheduleRuns(events, bot.id, id, entry.name);
		const latest = recentRuns[0];
		const row: ScheduleEntry = {
			id,
			botId: bot.id,
			title: entry.name,
			task: entry.task || entry.name,
			rhythm: formatRhythm(entry),
			enabled: entry.enabled,
			nextRunAt: due ? new Date(due).toISOString() : "",
			...(latest
				? {
						lastRunAt: latest.startedAt,
						lastOutcome: latest.outcome,
						...(latest.outcome !== "passed" && latest.summary ? { lastError: latest.summary } : {}),
					}
				: { lastOutcome: "idle" }),
			recentRuns,
		};
		return { row, index };
	});
}

function botService(ctx: NshHostContext) {
	if (!ctx.backend.bots) throw new NshHostError("SERVICE_UNAVAILABLE", "No bot service");
	return ctx.backend.bots;
}

async function loadDispatchEvents(ctx: NshHostContext): Promise<DispatchEvent[]> {
	const dispatch = botService(ctx).dispatch;
	if (!dispatch?.listEvents) return [];
	return (await dispatch.listEvents({ limit: 80 }).catch(() => ({ events: [] }))).events;
}

async function hydrateMembers(
	ctx: NshHostContext,
	roster: readonly BotSummary[],
	preloaded?: ReadonlyMap<string, BotDetail>,
	allRoster: readonly BotSummary[] = roster,
): Promise<BotSquadronMember[]> {
	const svc = botService(ctx);
	const [details, memories, runPages, handoffPages, events, catchUp, models, bindings] = await Promise.all([
		Promise.all(roster.map((b) => preloaded?.get(b.id) ?? svc.get({ id: b.id }))),
		Promise.all(roster.map((b) => readBotMemory(ctx.agentDir, b.id))),
		Promise.all(
			roster.map((b) =>
				svc.runs
					? svc
							.runs({ botId: b.id, limit: 8 })
							.then((p) => p.runs)
							.catch(() => [])
					: Promise.resolve([]),
			),
		),
		Promise.all(
			allRoster.map((b) =>
				svc.handoffs?.list
					? svc.handoffs
							.list({ botId: b.id, limit: 16 })
							.then((p) => p.handoffs)
							.catch(() => [])
					: Promise.resolve([]),
			),
		),
		loadDispatchEvents(ctx),
		svc.dispatch?.catchUp
			? svc.dispatch.catchUp().catch(() => ({ waiting: [] }))
			: Promise.resolve({ waiting: [] }),
		modelCatalog(ctx).listModels(),
		botBindings(ctx),
	]);
	const uniqueHandoffs = [...new Map(handoffPages.flat().map((h) => [h.handoffId, h])).values()];
	const nameById = new Map(allRoster.map((b) => [b.id, b.name]));
	return roster.map((bot, idx): BotSquadronMember => {
		const recentRuns = hydrateBotRuns(runPages[idx] ?? [], events, bot.id, bot.name);
		const { handoffs, handoffSummary } = hydrateBotHandoffs(uniqueHandoffs, bot.id, nameById);
		const { status, progressText } = resolveBotStatus(bot, recentRuns, handoffs, catchUp.waiting);
		return {
			...botSelection(bot, bindings, models),
			id: bot.id,
			nameZh: bot.name,
			nameEn: bot.name,
			role: bot.description,
			status,
			progressText,
			...(handoffSummary ? { handoffSummary } : {}),
			soulContent: details[idx]?.prompt ?? "",
			memoryContent: memories[idx] ?? "",
			recentRuns,
			handoffs,
		};
	});
}

function botOperations(ctx: NshHostContext) {
	const bots = () => botService(ctx);
	async function detail(id: unknown) {
		const bot = await bots().get({ id: String(id) });
		if (!bot) throw new NshHostError("NOT_FOUND", "Unknown bot");
		return bot;
	}
	const save = (b: BotDetail) => {
		if (b.approval === "pending")
			throw new NshHostError("BOT_UNAPPROVED", "Review the bot before editing it");
		return saveBot(ctx, b);
	};
	const list = async () => {
		const [roster, events] = await Promise.all([bots().list({}), loadDispatchEvents(ctx)]);
		return roster.flatMap((bot) => schedules(bot, events));
	};
	async function find(id: unknown) {
		const found = (await list()).find((s) => s.row.id === id);
		if (!found) throw new NshHostError("NOT_FOUND", "Unknown routine");
		const bot = await detail(found.row.botId);
		if (schedules(bot, [])[found.index]?.row.id !== id) throw new NshHostError("CONFLICT", "Routine changed");
		return { ...found, bot };
	}
	return { bots, detail, save, list, find };
}

function parseSchedulePatch(raw: unknown) {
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

function createScheduleOps(
	ctx: NshHostContext,
	ops: ReturnType<typeof botOperations>,
): Record<string, RpcHandler> {
	const { bots, detail, save, list, find } = ops;
	return {
		"ops.listSchedules": async () => (await list()).map((s) => s.row),
		"ops.createSchedule": async (raw) => {
			if (!raw || typeof raw !== "object" || Array.isArray(raw))
				throw new NshHostError("INVALID_ARGS", "Schedule payload must be an object");
			const input = raw as { botId?: unknown; title?: unknown; task?: unknown; rhythm?: unknown };
			const bot = await detail(input.botId);
			const title = typeof input.title === "string" ? input.title.trim() : "";
			if (!title) throw new NshHostError("INVALID_ARGS", "Missing title");
			if (input.task !== undefined && typeof input.task !== "string")
				throw new NshHostError("INVALID_ARGS", "Schedule task must be a string");
			const task = typeof input.task === "string" && input.task.trim() ? input.task.trim() : title;
			const entry = applyRhythm(
				{ name: title, task, frequency: "daily", time: "09:00", enabled: true },
				parseRhythm(String(input.rhythm ?? "")),
			);
			const saved = await save({ ...bot, schedule: [...bot.schedule, entry] });
			return schedules(saved, await loadDispatchEvents(ctx)).at(-1)?.row;
		},
		"ops.updateSchedule": async (id, raw) => {
			const { bot, index } = await find(id);
			const { title, task, enabled, parsed } = parseSchedulePatch(raw);
			const schedule = bot.schedule.map((e, i) => {
				if (i !== index) return e;
				const nextName = title ?? e.name;
				const updated: BotScheduleEntry = {
					...e,
					name: nextName,
					task: task !== undefined ? task || nextName : e.task,
					enabled: enabled ?? e.enabled,
				};
				return parsed ? applyRhythm(updated, parsed) : updated;
			});
			const saved = await save({ ...bot, schedule });
			return schedules(saved, await loadDispatchEvents(ctx))[index]?.row;
		},
		"ops.triggerScheduleNow": async (id) => {
			const { bot, index } = await find(id);
			if (bot.approval === "pending")
				throw new NshHostError("BOT_UNAPPROVED", "Review the bot before triggering its schedule");
			const dispatch = bots().dispatch;
			if (!dispatch) throw new NshHostError("SERVICE_UNAVAILABLE", "No dispatcher");
			const triggeredAt = Date.now();
			await dispatch.runRoutineNow({ botId: bot.id, index });
			const refreshed = schedules(bot, await loadDispatchEvents(ctx))[index]?.row;
			if (!refreshed) throw new NshHostError("NOT_FOUND", "Unknown routine");
			const lastMs = refreshed.lastRunAt ? Date.parse(refreshed.lastRunAt) : Number.NaN;
			if (!Number.isFinite(lastMs) || lastMs < triggeredAt - 1_000 || refreshed.lastOutcome === "idle")
				return {
					...refreshed,
					lastRunAt: new Date(triggeredAt).toISOString(),
					lastOutcome: "running" as const,
				};
			return refreshed;
		},
		"ops.deleteSchedule": async (id) => {
			const { bot, index } = await find(id);
			await save({ ...bot, schedule: bot.schedule.filter((_, i) => i !== index) });
		},
	};
}

export function createBotOps(ctx: NshHostContext): Record<string, RpcHandler> {
	const ops = botOperations(ctx);
	const { bots, detail, save } = ops;
	return {
		"ops.listBots": async () => hydrateMembers(ctx, await bots().list({})),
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
			if (kind !== "soul" && kind !== "memory")
				throw new NshHostError("INVALID_ARGS", "Invalid bot document kind");
			const content = assertValidDocText(text);
			const b = await detail(id);
			if (b.approval === "pending")
				throw new NshHostError("BOT_UNAPPROVED", "Review the bot before editing it");
			if (kind === "memory") await writeBotMemory(ctx.agentDir, b.id, content);
			else await save({ ...b, prompt: content });
			const [updated, roster] = await Promise.all([detail(id), bots().list({})]);
			const [member] = await hydrateMembers(ctx, [updated], new Map([[updated.id, updated]]), roster);
			return member;
		},
		...createScheduleOps(ctx, ops),
	};
}
