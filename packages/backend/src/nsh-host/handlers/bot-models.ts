import type { BotDetail, BotSummary } from "@drone/shared";
import { normalizeAntigravityModelRef } from "../../session-engine/antigravity-credential-compat";
import { preferences } from "../state";
import { type ModelInfo, type NshHostContext, NshHostError } from "../types";
import { readPiDefaultModel } from "./pi-default-model";

export async function saveBot(ctx: NshHostContext, b: BotDetail) {
	if (!ctx.backend.bots) throw new NshHostError("SERVICE_UNAVAILABLE", "No bot service");
	return ctx.backend.bots.save({
		id: b.id,
		name: b.name,
		description: b.description,
		prompt: b.prompt,
		tools: b.tools,
		model: b.model,
		avatar: b.avatar,
		memory: b.memory,
		enabled: b.enabled,
		memoryAccess: b.memoryAccess,
		permission: b.permission,
		schedule: b.schedule,
		playbooks: b.playbooks,
		skills: b.skills,
		extensions: b.extensions,
		mcpServers: b.mcpServers,
	});
}

export const modelRef = (m: ModelInfo) => `${m.provider}/${m.id}`;

export const BUILTIN_BOT_AVATARS: ReadonlySet<string> = new Set([
	"bee",
	"dragonfly",
	"beetle",
	"mantis",
	"ant",
]);
const FORBIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_BOT_AVATAR_BY_ID: Readonly<Record<string, string>> = Object.freeze({
	main: "bee",
	bee: "bee",
	literature: "dragonfly",
	dragonfly: "dragonfly",
	butterfly: "dragonfly",
	analysis: "beetle",
	beetle: "beetle",
	review: "mantis",
	mantis: "mantis",
	knowledge: "ant",
	ant: "ant",
});

function normalizeInsectAvatar(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "butterfly") return "dragonfly";
	return BUILTIN_BOT_AVATARS.has(lower) ? lower : undefined;
}

function defaultInsectForBotId(botId: string): string {
	const lower = botId.trim().toLowerCase();
	return Object.hasOwn(DEFAULT_BOT_AVATAR_BY_ID, lower) ? (DEFAULT_BOT_AVATAR_BY_ID[lower] ?? "bee") : "bee";
}

function sanitizeAvatarOverrides(raw: unknown): Record<string, string> {
	const out = Object.create(null) as Record<string, string>;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
		const normalized = normalizeInsectAvatar(value);
		if (normalized) out[key] = normalized;
	}
	return out;
}

export async function botAvatarOverrides(ctx: NshHostContext): Promise<Record<string, string>> {
	return sanitizeAvatarOverrides((await preferences(ctx).read()).botAvatarOverrides);
}

export function resolveBotAvatar(bot: BotSummary, overrides: Readonly<Record<string, string>>): string {
	const override =
		!FORBIDDEN_RECORD_KEYS.has(bot.id) && Object.hasOwn(overrides, bot.id)
			? normalizeInsectAvatar(overrides[bot.id])
			: undefined;
	return override ?? normalizeInsectAvatar(bot.avatar) ?? defaultInsectForBotId(bot.id);
}

// Saving a definition confirms its digest. Keep shipped and unreviewed
// definitions untouched by using the per-bot preference override.
export async function storeBotAvatar(ctx: NshHostContext, bot: BotDetail, rawAvatar: unknown): Promise<void> {
	if (FORBIDDEN_RECORD_KEYS.has(bot.id)) throw new NshHostError("INVALID_ARGS", "Invalid bot id");
	let avatar: string | null;
	if (rawAvatar === null) {
		avatar = null;
	} else if (typeof rawAvatar === "string" && BUILTIN_BOT_AVATARS.has(rawAvatar)) {
		avatar = rawAvatar;
	} else {
		throw new NshHostError("INVALID_ARGS", "Invalid bot avatar");
	}
	if (bot.source !== "builtin" && bot.source !== "user") {
		throw new NshHostError("INVALID_ARGS", "Read-only bot");
	}
	const useOverride = bot.source === "builtin" || bot.approval === "pending";
	if (useOverride) {
		await preferences(ctx).update((old) => {
			const next = Object.create(null) as Record<string, string>;
			for (const [k, v] of Object.entries(sanitizeAvatarOverrides(old.botAvatarOverrides))) {
				if (k !== bot.id) next[k] = v;
			}
			if (avatar !== null) next[bot.id] = avatar;
			return { ...old, botAvatarOverrides: next };
		});
		const verified = (await botAvatarOverrides(ctx))[bot.id] ?? null;
		if (verified !== avatar) throw Error("Bot avatar preference verification failed");
		return;
	}
	const saved = await saveBot(ctx, { ...bot, avatar: avatar ?? undefined });
	if ((saved.avatar ?? null) !== avatar) throw Error("Bot avatar verification failed");
	await preferences(ctx).update((old) => {
		if (!old.botAvatarOverrides || !Object.hasOwn(old.botAvatarOverrides, bot.id)) return old;
		const next = Object.create(null) as Record<string, string>;
		for (const [k, v] of Object.entries(sanitizeAvatarOverrides(old.botAvatarOverrides))) {
			if (k !== bot.id) next[k] = v;
		}
		return { ...old, botAvatarOverrides: next };
	});
}

export async function botBindings(ctx: NshHostContext) {
	const [prefs, nshPrefs] = await Promise.all([ctx.backend.models?.getPrefs(), preferences(ctx).read()]);
	const overrides = prefs?.subagentModels ?? {};
	const notices = new Set(nshPrefs.fallbackBotIds);
	const avatarOverrides = sanitizeAvatarOverrides(nshPrefs.botAvatarOverrides);
	const ref = (b: BotSummary) => overrides[b.id] ?? overrides[b.name] ?? b.model;
	return { ref, notices, avatarOverrides };
}

export function botSelection(
	bot: BotSummary,
	bindings: Awaited<ReturnType<typeof botBindings>>,
	models: ModelInfo[],
) {
	const requested = bindings.ref(bot);
	const model = models.find((m) => m.enabled && modelRef(m) === requested);
	return {
		model: model ? modelRef(model) : null,
		modelFallback: !model && Boolean(requested || bindings.notices.has(bot.id)),
	};
}

// Saving a definition confirms its digest. Keep shipped and unreviewed
// definitions untouched by using the existing per-bot override.
export async function storeBotModel(
	ctx: NshHostContext,
	bot: BotDetail,
	model: string | null,
	fallback = false,
) {
	const models = ctx.backend.models;
	if (!models) throw new NshHostError("SERVICE_UNAVAILABLE", "No model service");
	const useOverride = bot.source === "builtin" || bot.approval === "pending";
	if (useOverride) {
		await models.setSubagentModel(bot.id, model);
		if (((await models.getSubagentModel(bot.id)) ?? null) !== model)
			throw Error("Bot preference verification failed");
	} else {
		if (bot.source !== "user") throw new NshHostError("INVALID_ARGS", "Read-only bot");
		const saved = await saveBot(ctx, { ...bot, model: model ?? undefined });
		if ((saved.model ?? null) !== model) throw Error("Bot model verification failed");
	}
	for (const key of new Set([bot.id, bot.name])) {
		if (useOverride && key === bot.id) continue;
		if (await models.getSubagentModel(key)) await models.setSubagentModel(key, null);
	}
	await preferences(ctx).update((old) => {
		const ids = new Set(old.fallbackBotIds);
		if (fallback) ids.add(bot.id);
		else ids.delete(bot.id);
		return { ...old, fallbackBotIds: [...ids] };
	});
}

export async function unbindModel(ctx: NshHostContext, ref: string) {
	const { bots } = ctx.backend;
	if (!bots) return;
	const bindings = await botBindings(ctx);
	for (const bot of await bots.list({})) {
		if (bindings.ref(bot) !== ref) continue;
		const current = await bots.get({ id: bot.id });
		if (current && bindings.ref(current) === ref) await storeBotModel(ctx, current, null, true);
	}
}

export async function sessionModel(ctx: NshHostContext, id: string, models: ModelInfo[], override?: string) {
	const enabled = models.filter((m) => m.enabled);
	if (override) {
		const normalizedOverride = normalizeAntigravityModelRef(override);
		const chosen = enabled.find((model) => modelRef(model) === normalizedOverride);
		if (!chosen) throw new NshHostError("MODEL_UNAVAILABLE", "Model unavailable");
		return { provider: chosen.provider, modelId: chosen.id };
	}
	if (!enabled.length) return {};
	const bot = await ctx.backend.bots?.get({ id });
	const selected = bot ? botSelection(bot, await botBindings(ctx), enabled).model : null;
	const requested = selected ?? (await preferences(ctx).read()).defaultModel;
	const normalizedRequested = requested ? normalizeAntigravityModelRef(requested) : requested;
	// No Drone default: Pi's own settings.json default, when that model is available here.
	const piDefault = requested ? undefined : readPiDefaultModel(ctx);
	const piRef = piDefault
		? normalizeAntigravityModelRef(`${piDefault.provider}/${piDefault.modelId}`)
		: undefined;
	const m =
		enabled.find((m) => modelRef(m) === normalizedRequested) ??
		(piRef ? enabled.find((m) => modelRef(m) === piRef) : undefined) ??
		enabled[0];
	return m ? { provider: m.provider, modelId: m.id } : {};
}

const VISION_UNSUPPORTED_MSG =
	"当前所选模型不支持图片输入，请在顶部切换支持视觉的模型（如 Antigravity Gemini / Claude / GPT-5）后再发送。";

export async function assertVisionSupported(
	ctx: NshHostContext,
	models: ModelInfo[],
	botId: string,
	current?: { provider: string; modelId: string } | null,
	override?: string,
): Promise<void> {
	const enabled = models.filter((m) => m.enabled);
	if (!enabled.length) return;
	let target: ModelInfo | undefined;
	if (override) {
		const normalizedOverride = normalizeAntigravityModelRef(override);
		target = enabled.find((m) => modelRef(m) === normalizedOverride);
	} else if (current) {
		target = enabled.find((m) => m.provider === current.provider && m.id === current.modelId);
	} else {
		const resolved = await sessionModel(ctx, botId, models);
		if (resolved.provider && resolved.modelId) {
			target = enabled.find((m) => m.provider === resolved.provider && m.id === resolved.modelId);
		}
	}
	if (target && !target.supportsVision) {
		throw new NshHostError("VISION_UNSUPPORTED", VISION_UNSUPPORTED_MSG);
	}
}
