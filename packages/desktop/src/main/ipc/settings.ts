import { type BackendServices, getRuntimeEnvironmentStatus, updateAntigravityRuntime } from "@drone/backend";
import type {
	CustomProviderInput,
	CustomProviderUpdateInput,
	ListProvidersOptions,
	LiteratureTranslateInput,
	ProviderModelOverrideInput,
	SubagentThinkingLevel,
	SyncProviderModelsInput,
} from "@drone/shared";
import { SettingsContract } from "@drone/shared";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

/** 设置写入、凭据、模型配置变更与消耗模型额度的补全仅接受应用主窗口主框架调用（插件 webview 与副框架被拒）。 */
const SETTINGS_MUTATIONS = new Set([
	"saveApiKey",
	"removeCredential",
	"addCustomProvider",
	"updateCustomProvider",
	"removeCustomProvider",
	"setProviderBaseUrl",
	"setProviderModelOverride",
	"syncProviderModels",
	"testProvider",
	"setModelHidden",
	"setModelsHidden",
	"setProviderHidden",
	"setSubagentModel",
	"setSubagentThinking",
	"setBackgroundReviewerModel",
	"setSummaryModel",
	"setSearchModel",
	"setTranslationModel",
	"translateLiteratureSelection",
	"startProviderLogin",
	"cancelProviderLogin",
	"respondProviderLogin",
	"updateAntigravityRuntime",
]);

type SettingsServices = Pick<BackendServices, "settings" | "models" | "login" | "subagents"> &
	Partial<Pick<BackendServices, "translateLiteratureSelection">>;

/** 设置域：provider 设置 + 模型偏好 + 登录 + 子智能体列表 */
export function registerSettingsIpc(services: SettingsServices): void {
	const { settings, models, login, subagents } = services;
	const implementation: ContractImplementation<typeof SettingsContract> = {
		listProviders: (...args) => settings.listProviders(args[0] as ListProvidersOptions | undefined),
		saveApiKey: (providerId, key) => settings.saveApiKey(providerId, key),
		removeCredential: (providerId) => settings.removeCredential(providerId),
		addCustomProvider: (input) => settings.addCustomProvider(input as CustomProviderInput),
		updateCustomProvider: (input) => settings.updateCustomProvider(input as CustomProviderUpdateInput),
		removeCustomProvider: (providerId) => settings.removeCustomProvider(providerId),
		setProviderBaseUrl: (...args) => settings.setProviderBaseUrl(args[0], args[1], args[2]),
		setProviderModelOverride: (input) =>
			settings.setProviderModelOverride(input as ProviderModelOverrideInput),
		syncProviderModels: (input) => settings.syncProviderModels(input as SyncProviderModelsInput),
		testProvider: (...args) => settings.testProvider(args[0], args[1]),
		getModelPrefs: () => models.getPrefs(),
		setModelHidden: (provider, modelId, hidden) => models.setModelHidden(provider, modelId, hidden),
		setModelsHidden: (provider, modelIds, hidden) => models.setModelsHidden(provider, modelIds, hidden),
		setProviderHidden: (provider, hidden) => models.setProviderHidden(provider, hidden),
		setSubagentModel: (agent, modelRef) => models.setSubagentModel(agent, modelRef),
		setSubagentThinking: (agent, level) =>
			models.setSubagentThinking(agent, level as SubagentThinkingLevel | null),
		setBackgroundReviewerModel: (enabled) => models.setBackgroundReviewerModel(enabled),
		getSummaryModel: async () => (await models.getSummaryModel()) ?? null,
		setSummaryModel: (modelRef) => models.setSummaryModel(modelRef),
		getSearchModel: async () => (await models.getSearchModel()) ?? null,
		setSearchModel: (modelRef) => models.setSearchModel(modelRef),
		getTranslationModel: async () => (await models.getTranslationModel()) ?? null,
		setTranslationModel: (modelRef) => models.setTranslationModel(modelRef),
		translateLiteratureSelection: (input) => {
			if (typeof services.translateLiteratureSelection !== "function") {
				throw new Error("Literature translation service is unavailable");
			}
			return services.translateLiteratureSelection(input as LiteratureTranslateInput);
		},
		listSubagents: () => subagents.listAvailable(),
		startProviderLogin: (loginId, providerId) => login.startLogin(loginId, providerId),
		cancelProviderLogin: (loginId) => login.cancel(loginId),
		respondProviderLogin: (loginId, promptId, value) => login.respond(loginId, promptId, value),
		getRuntimeEnvironmentStatus: () => getRuntimeEnvironmentStatus(),
		updateAntigravityRuntime: () => updateAntigravityRuntime(),
	};
	bindContract(SettingsContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (SETTINGS_MUTATIONS.has(method)) assertMainFrame(event, "Settings", method);
		},
	});
}
