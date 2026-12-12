import { isModelHidden } from "@drone/shared";
import { ANTIGRAVITY_PROVIDER_ID } from "../../session-engine/antigravity-cli-login";
import {
	type ModelInfo,
	type NshHostContext,
	NshHostError,
	type ProviderAuthInfo,
	type RpcHandler,
} from "../types";
import { modelRef, unbindModel } from "./bot-models";
import { authorize } from "./native-auth";

function displayName(id: string, name: string) {
	if (id === ANTIGRAVITY_PROVIDER_ID) return "Google Antigravity";
	if (id === "openai-codex") return "OpenAI Codex";
	return name && name !== id
		? name
		: id
				.split("-")
				.map((s) => s.charAt(0).toUpperCase() + s.slice(1))
				.join(" ");
}

export function modelCatalog({ backend }: NshHostContext) {
	const { settings, models } = backend;
	const listProviders = async (): Promise<ProviderAuthInfo[]> =>
		((await settings?.listProviders()) ?? []).map((p) => ({
			provider: p.id,
			label: displayName(p.id, p.name),
			authKind: p.oauth ? "oauth" : "api-key",
			connected: Boolean(p.configured),
		}));
	const listModels = async (): Promise<ModelInfo[]> => {
		if (!settings || !models) return [];
		const providers = (await settings.listProviders()).filter((p) => p.configured);
		let prefs = await models.getPrefs();
		for (const p of providers) {
			if (!prefs.hiddenProviders?.includes(p.id) && prefs.hiddenModels[p.id]?.length && p.models.length) {
				const visible = p.models.filter((m) => !isModelHidden(prefs, p.id, m.id)).map((m) => m.id);
				prefs = visible.length
					? await models.setModelsHidden(p.id, visible, false)
					: await models.setProviderHidden(p.id, true);
			}
		}
		return providers.flatMap((p) =>
			p.models.map((m) => ({
				provider: p.id,
				providerName: displayName(p.id, p.name),
				id: m.id,
				label: m.name || m.id,
				contextWindow: m.contextWindow ?? 0,
				supportsVision: m.imageInput ?? false,
				enabled: Boolean(prefs.hiddenProviders?.includes(p.id)) && !isModelHidden(prefs, p.id, m.id),
			})),
		);
	};
	const resolve = async (ref: unknown) => {
		const hits = (await listModels()).filter(
			(m) => ref === `${m.provider}/${m.id}` || (!String(ref).includes("/") && m.id === ref),
		);
		if (hits.length !== 1 || !hits[0]) throw new NshHostError("INVALID_ARGS", "Unknown or ambiguous model");
		return hits[0];
	};
	return { listModels, listProviders, resolve };
}
export function modelHandlers(ctx: NshHostContext) {
	const { backend } = ctx;
	const { settings, models } = backend;
	const { listModels, listProviders, resolve } = modelCatalog(ctx);
	return {
		"settings.listModels": listModels,
		"settings.listProviders": listProviders,
		"settings.authorizeProvider": async (provider, kind) => {
			const p = (await listProviders()).find((p) => p.provider === provider && p.authKind === kind);
			if (!p) throw new NshHostError("INVALID_ARGS", "Unknown provider or method");
			await authorize(backend, p);
			const result = (await listProviders()).find((q) => q.provider === provider);
			if (!result?.connected) throw new Error("Authorization not confirmed");
			return result;
		},
		"settings.configureModel": async (ref, patch) => {
			const m = await resolve(ref);
			const { supportsVision, contextWindow } = (patch ?? {}) as Partial<ModelInfo>;
			if (
				!settings ||
				(supportsVision === undefined && contextWindow === undefined) ||
				(supportsVision !== undefined && typeof supportsVision !== "boolean") ||
				(contextWindow !== undefined && !Number.isSafeInteger(contextWindow))
			)
				throw new NshHostError("INVALID_ARGS", "Invalid model settings");
			await settings.setProviderModelOverride({
				providerId: m.provider,
				modelId: m.id,
				imageInput: supportsVision,
				contextWindow,
			});
			return listModels();
		},
		"settings.toggleModelEnabled": async (ref, enabled) => {
			const m = await resolve(ref);
			if (!models || typeof enabled !== "boolean") throw new NshHostError("INVALID_ARGS", "Expected boolean");
			if (!enabled && m.enabled) await unbindModel(ctx, modelRef(m));
			if (!(await models.getPrefs()).hiddenProviders?.includes(m.provider)) {
				if (enabled) await models.setModelsHidden(m.provider, [m.id], false);
			} else await models.setModelHidden(m.provider, m.id, !enabled);
			return listModels();
		},
	} satisfies Record<string, RpcHandler>;
}
