import { isModelHidden } from "@drone/shared";
import {
	ANTIGRAVITY_PROVIDER_ID,
	LEGACY_ANTIGRAVITY_PROVIDER_ID,
	normalizeAntigravityProviderId,
} from "../../session-engine/antigravity-cli-login";
import { normalizeAntigravityModelRef } from "../../session-engine/antigravity-credential-compat";
import {
	type ModelInfo,
	type NshHostContext,
	NshHostError,
	type ProviderAuthInfo,
	type RpcHandler,
} from "../types";
import { modelRef, unbindModel } from "./bot-models";
import { authorize } from "./native-auth";
import { readPersistedSessionModel } from "./session-context-window";

function displayName(id: string, name: string) {
	if (id === ANTIGRAVITY_PROVIDER_ID || id === LEGACY_ANTIGRAVITY_PROVIDER_ID) return "Google Antigravity";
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
			...(p.authLabel ? { accountHint: p.authLabel } : {}),
		}));
	const listModels = async (): Promise<ModelInfo[]> => {
		if (!settings || !models) return [];
		const providers = (await settings.listProviders()).filter((p) => p.configured);
		const prefs = await models.getPrefs();
		return providers.flatMap((p) =>
			p.models.map((m) => ({
				provider: p.id,
				providerName: displayName(p.id, p.name),
				id: m.id,
				label: m.name || m.id,
				contextWindow: m.contextWindow ?? 0,
				supportsVision: m.imageInput ?? false,
				enabled:
					Boolean(prefs.hiddenProviders?.includes(p.id) || prefs.hiddenModels[p.id]?.length) &&
					!isModelHidden(prefs, p.id, m.id),
			})),
		);
	};
	const resolve = async (ref: unknown) => {
		const target = typeof ref === "string" ? normalizeAntigravityModelRef(ref) : ref;
		const hits = (await listModels()).filter(
			(m) => target === `${m.provider}/${m.id}` || (!String(target).includes("/") && m.id === target),
		);
		if (hits.length !== 1 || !hits[0]) throw new NshHostError("INVALID_ARGS", "Unknown or ambiguous model");
		return hits[0];
	};
	return { listModels, listProviders, resolve };
}
function pickRecommendedModelIds(providerModels: readonly ModelInfo[], limit = 2): string[] {
	const vision = providerModels.filter((m) => m.supportsVision);
	const textOnly = providerModels.filter((m) => !m.supportsVision);
	return [...vision, ...textOnly].slice(0, limit).map((m) => m.id);
}

async function refreshAuthorizedProvider(
	settings: NshHostContext["backend"]["settings"],
	provider: unknown,
	authKind: ProviderAuthInfo["authKind"],
): Promise<void> {
	if ((provider !== ANTIGRAVITY_PROVIDER_ID && authKind !== "oauth") || typeof provider !== "string") return;
	if (typeof settings?.syncProviderModels === "function") {
		await settings.syncProviderModels({ providerId: provider }).catch(() => undefined);
	} else {
		await settings?.listProviders({ forceNetwork: true }).catch(() => undefined);
	}
}

async function refreshActiveSessionsModel(
	sessions: NshHostContext["backend"]["sessions"],
	provider: string,
	modelId: string,
): Promise<void> {
	if (!sessions?.setModel) return;
	const active = sessions.listActiveSessionRuntime?.() ?? [];
	if (!active.length) return;
	const targetProvider = normalizeAntigravityProviderId(provider);
	const metas = (await sessions.listAllSessions?.().catch(() => [])) ?? [];
	const metaById = new Map(metas.map((item) => [item.sessionId, item]));
	for (const runtime of active) {
		const meta = metaById.get(runtime.sessionId);
		const current =
			meta?.model ?? (meta?.sessionFile ? await readPersistedSessionModel(meta.sessionFile) : null);
		if (!current) continue;
		if (normalizeAntigravityProviderId(current.provider) !== targetProvider || current.modelId !== modelId) {
			continue;
		}
		await sessions.setModel(runtime.sessionId, targetProvider, modelId).catch(() => undefined);
	}
}

export function modelHandlers(ctx: NshHostContext) {
	const { backend } = ctx;
	const { settings, models } = backend;
	const { listModels, listProviders, resolve } = modelCatalog(ctx);
	return {
		"settings.listModels": listModels,
		"settings.listProviders": listProviders,
		"settings.authorizeProvider": async (rawProvider, kind?) => {
			const provider =
				typeof rawProvider === "string" ? normalizeAntigravityProviderId(rawProvider) : rawProvider;
			const p = (await listProviders()).find(
				(item) => item.provider === provider && (kind === undefined || item.authKind === kind),
			);
			if (!p) throw new NshHostError("INVALID_ARGS", "Unknown provider or method");
			await authorize(backend, p);
			settings?.invalidateCatalogCache?.();
			await refreshAuthorizedProvider(settings, provider, p.authKind);
			const result = (await listProviders()).find((q) => q.provider === provider);
			if (!result?.connected) throw new Error("Authorization not confirmed");
			if (models && typeof provider === "string") {
				const providerModels = (await listModels()).filter((m) => m.provider === provider);
				if (providerModels.length > 0 && !providerModels.some((m) => m.enabled)) {
					const recommended = pickRecommendedModelIds(providerModels, 2);
					if (recommended.length > 0) await models.setModelsHidden(provider, recommended, false);
				}
			}
			return result;
		},
		"settings.logoutProvider": async (rawProvider): Promise<ProviderAuthInfo[]> => {
			if (!settings) throw new NshHostError("SERVICE_UNAVAILABLE", "Settings unavailable");
			const provider = typeof rawProvider === "string" ? normalizeAntigravityProviderId(rawProvider) : "";
			if (!provider || !(await listProviders()).some((p) => p.provider === provider)) {
				throw new NshHostError("INVALID_ARGS", "Unknown provider");
			}
			await settings.removeCredential(provider);
			return listProviders();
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
			await refreshActiveSessionsModel(backend.sessions, m.provider, m.id).catch(() => undefined);
			return listModels();
		},
		"settings.toggleModelEnabled": async (ref, enabled) => {
			const m = await resolve(ref);
			if (!models || typeof enabled !== "boolean") throw new NshHostError("INVALID_ARGS", "Expected boolean");
			if (!enabled && m.enabled) await unbindModel(ctx, modelRef(m));
			if ((await models.getPrefs()).hiddenProviders?.includes(m.provider)) {
				await models.setModelHidden(m.provider, m.id, !enabled);
			} else {
				const selected = (await listModels())
					.filter((model) => model.provider === m.provider && (model.id === m.id ? enabled : model.enabled))
					.map((model) => model.id);
				if (selected.length) await models.setModelsHidden(m.provider, selected, false);
				else await models.setProviderHidden(m.provider, true);
			}
			return listModels();
		},
	} satisfies Record<string, RpcHandler>;
}
