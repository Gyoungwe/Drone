import type {
	CustomProviderInput,
	CustomProviderUpdateInput,
	ModelPrefs,
	ProviderModelOverrideInput,
	ProviderTestResult,
	SubagentThinkingLevel,
	SyncProviderModelsInput,
	SyncProviderModelsResult,
} from "@drone/shared";
import { getPi } from "../api";
import { formatErrorMessage } from "../lib/format";
import { optimisticUpdate } from "../lib/optimistic";
import { useSessionsStore } from "./sessions";

export interface SettingsProviderSliceState {
	modelPrefs: ModelPrefs | null;
	testResults: Record<string, ProviderTestResult | "testing">;
	error: string | null;
}

type SetProviderState = (
	partial:
		| Partial<SettingsProviderSliceState>
		| ((state: SettingsProviderSliceState) => Partial<SettingsProviderSliceState>),
) => void;

const emptyModelPrefs = (): ModelPrefs => ({
	hiddenModels: {},
	subagentModels: {},
	subagentThinking: {},
	backgroundReviewerModel: false,
});

export interface SettingsProviderActions {
	saveKey: (providerId: string, key: string) => Promise<void>;
	removeCredential: (providerId: string) => Promise<void>;
	addCustom: (input: CustomProviderInput) => Promise<void>;
	updateCustom: (input: CustomProviderUpdateInput) => Promise<void>;
	removeCustom: (providerId: string) => Promise<void>;
	setProviderBaseUrl: (providerId: string, baseUrl: string, apiKey?: string) => Promise<void>;
	test: (providerId: string) => Promise<void>;
	setModelOverride: (input: ProviderModelOverrideInput) => Promise<void>;
	syncProviderModels: (input: SyncProviderModelsInput) => Promise<SyncProviderModelsResult>;
	setModelHidden: (provider: string, modelId: string, hidden: boolean) => Promise<void>;
	setModelsHidden: (provider: string, modelIds: string[], hidden: boolean) => Promise<void>;
	setProviderHidden: (provider: string, hidden: boolean) => Promise<void>;
	setSubagentModel: (agent: string, modelRef: string | null) => Promise<void>;
	setSubagentThinking: (agent: string, level: SubagentThinkingLevel | null) => Promise<void>;
}

async function runWithError(
	set: SetProviderState,
	action: () => Promise<void>,
	rethrow = false,
): Promise<void> {
	try {
		await action();
	} catch (error) {
		set({ error: formatErrorMessage(error) });
		if (rethrow) throw error;
	}
}

function computeNextModelPrefs(
	base: ModelPrefs,
	provider: string,
	modelIds: readonly string[],
	hidden: boolean,
): ModelPrefs {
	if (!hidden) {
		const providers = new Set(base.hiddenProviders ?? []);
		providers.add(provider);
		const prefix = `${provider}/`;
		const remainingShown = (base.shownModels ?? []).filter((key) => !key.startsWith(prefix));
		const hiddenModels = { ...base.hiddenModels };
		delete hiddenModels[provider];
		return {
			...base,
			hiddenModels,
			hiddenProviders: [...providers].sort(),
			shownModels: [...new Set([...remainingShown, ...modelIds.map((id) => `${provider}/${id}`)])].sort(),
		};
	}
	if (base.hiddenProviders?.includes(provider)) {
		const shown = new Set(base.shownModels ?? []);
		for (const id of modelIds) {
			const key = `${provider}/${id}`;
			shown.delete(key);
		}
		const next: ModelPrefs = { ...base };
		if (shown.size) next.shownModels = [...shown].sort();
		else delete next.shownModels;
		return next;
	}
	const hiddenSet = new Set(base.hiddenModels[provider] ?? []);
	for (const id of modelIds) {
		hiddenSet.add(id);
	}
	const hiddenModels = { ...base.hiddenModels };
	if (hiddenSet.size) hiddenModels[provider] = [...hiddenSet];
	else delete hiddenModels[provider];
	return { ...base, hiddenModels };
}

async function updateHiddenModelsOptimistically(
	set: SetProviderState,
	get: () => SettingsProviderSliceState,
	provider: string,
	modelIds: readonly string[],
	hidden: boolean,
	syncRemote: () => Promise<unknown>,
): Promise<void> {
	const previous = get().modelPrefs;
	const base = previous ?? emptyModelPrefs();
	const nextPrefs = computeNextModelPrefs(base, provider, modelIds, hidden);
	await optimisticUpdate({
		apply: () => set({ modelPrefs: nextPrefs }),
		sync: async () => {
			await syncRemote();
			await useSessionsStore.getState().loadModels();
		},
		revert: async () => {
			const modelPrefs = await getPi()
				.getModelPrefs()
				.catch(() => previous);
			set({ modelPrefs });
		},
		onError: (error) => set({ error: formatErrorMessage(error) }),
	});
}

async function updateProviderHiddenOptimistically(
	set: SetProviderState,
	get: () => SettingsProviderSliceState,
	provider: string,
	hidden: boolean,
): Promise<void> {
	const previous = get().modelPrefs;
	const base = previous ?? emptyModelPrefs();
	const providers = new Set(base.hiddenProviders ?? []);
	if (hidden) providers.add(provider);
	else providers.delete(provider);
	const hiddenModels = { ...base.hiddenModels };
	delete hiddenModels[provider];
	const prefix = `${provider}/`;
	const remainingShown = (base.shownModels ?? []).filter((key) => !key.startsWith(prefix));
	const next: ModelPrefs = {
		...base,
		hiddenModels,
		...(providers.size ? { hiddenProviders: [...providers].sort() } : {}),
		...(remainingShown.length ? { shownModels: remainingShown } : {}),
	};
	if (!providers.size) delete next.hiddenProviders;
	if (!remainingShown.length) delete next.shownModels;
	await optimisticUpdate({
		apply: () => set({ modelPrefs: next }),
		sync: async () => {
			const saved = await getPi().setProviderHidden(provider, hidden);
			set({ modelPrefs: saved });
			await useSessionsStore.getState().loadModels();
		},
		revert: async () => {
			const modelPrefs = await getPi()
				.getModelPrefs()
				.catch(() => previous);
			set({ modelPrefs });
		},
		onError: (error) => set({ error: formatErrorMessage(error) }),
	});
}

function createCredentialActions(set: SetProviderState, afterMutation: () => Promise<void>) {
	return {
		saveKey: (providerId: string, key: string) =>
			runWithError(set, async () => {
				await getPi().saveApiKey(providerId, key);
				await afterMutation();
			}),
		removeCredential: (providerId: string) =>
			runWithError(set, async () => {
				await getPi().removeCredential(providerId);
				await afterMutation();
			}),
		addCustom: (input: CustomProviderInput) =>
			runWithError(
				set,
				async () => {
					await getPi().addCustomProvider(input);
					await afterMutation();
				},
				true,
			),
		updateCustom: (input: CustomProviderUpdateInput) =>
			runWithError(
				set,
				async () => {
					await getPi().updateCustomProvider(input);
					await afterMutation();
				},
				true,
			),
		removeCustom: (providerId: string) =>
			runWithError(set, async () => {
				await getPi().removeCustomProvider(providerId);
				await afterMutation();
			}),
		setProviderBaseUrl: (providerId: string, baseUrl: string, apiKey?: string) =>
			runWithError(
				set,
				async () => {
					await getPi().setProviderBaseUrl(providerId, baseUrl, apiKey);
					await afterMutation();
				},
				true,
			),
	};
}

function createModelPrefActions(
	set: SetProviderState,
	get: () => SettingsProviderSliceState,
	afterMutation: () => Promise<void>,
) {
	return {
		setModelOverride: async (input: ProviderModelOverrideInput) => {
			await getPi().setProviderModelOverride(input);
			await afterMutation();
		},
		syncProviderModels: async (input: SyncProviderModelsInput) => {
			const result = await getPi().syncProviderModels(input);
			await afterMutation();
			return result;
		},
		setModelHidden: (provider: string, modelId: string, hidden: boolean) =>
			updateHiddenModelsOptimistically(set, get, provider, [modelId], hidden, () =>
				getPi().setModelHidden(provider, modelId, hidden),
			),
		setModelsHidden: (provider: string, modelIds: string[], hidden: boolean) =>
			updateHiddenModelsOptimistically(set, get, provider, modelIds, hidden, () =>
				getPi().setModelsHidden(provider, modelIds, hidden),
			),
		setProviderHidden: (provider: string, hidden: boolean) =>
			updateProviderHiddenOptimistically(set, get, provider, hidden),
		setSubagentModel: async (agent: string, modelRef: string | null) => {
			const previous = get().modelPrefs;
			try {
				set({ modelPrefs: await getPi().setSubagentModel(agent, modelRef) });
			} catch (error) {
				set({ modelPrefs: previous, error: formatErrorMessage(error) });
			}
		},
		setSubagentThinking: async (agent: string, level: SubagentThinkingLevel | null) => {
			const previous = get().modelPrefs;
			try {
				set({ modelPrefs: await getPi().setSubagentThinking(agent, level) });
			} catch (error) {
				set({ modelPrefs: previous, error: formatErrorMessage(error) });
			}
		},
		test: async (providerId: string) => {
			set((state) => ({ testResults: { ...state.testResults, [providerId]: "testing" } }));
			try {
				const result = await getPi().testProvider(providerId);
				set((state) => ({ testResults: { ...state.testResults, [providerId]: result } }));
			} catch (error) {
				set((state) => ({
					testResults: {
						...state.testResults,
						[providerId]: { ok: false, error: formatErrorMessage(error) },
					},
				}));
			}
		},
	};
}

export function createSettingsProviderActions(
	set: SetProviderState,
	get: () => SettingsProviderSliceState,
	afterMutation: () => Promise<void>,
): SettingsProviderActions {
	return {
		...createCredentialActions(set, afterMutation),
		...createModelPrefActions(set, get, afterMutation),
	};
}
