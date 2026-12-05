import {
	type BackendServices,
	getRuntimeEnvironmentStatus,
	type SessionServicePort,
	updateAntigravityRuntime,
} from "@drone/backend";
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
import { BrowserWindow } from "electron";
import { bindContract, type ContractImplementation } from "./bind-contract";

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

function assertMainFrame(event: unknown, method: string): void {
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	if (
		!invokeEvent.sender ||
		!BrowserWindow.fromWebContents(invokeEvent.sender) ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	) {
		throw new Error(`Settings ${method} requires the application main frame`);
	}
}

function resolveSettingsServices(
	backendOrServices: BackendServices | SessionServicePort,
	services?: Pick<BackendServices, "settings" | "models" | "login" | "subagents">,
) {
	const backend = "sessions" in backendOrServices ? backendOrServices.sessions : backendOrServices;
	const hostServices = services ?? ("sessions" in backendOrServices ? backendOrServices : undefined);
	const legacy = backend as SessionServicePort & {
		listSubagents?: BackendServices["subagents"]["listAvailable"];
	};
	const settings =
		hostServices?.settings ??
		("settings" in backend
			? (backend as SessionServicePort & Pick<BackendServices, "settings">).settings
			: undefined);
	const models =
		hostServices?.models ??
		("models" in backend
			? (backend as SessionServicePort & Pick<BackendServices, "models">).models
			: undefined);
	const login =
		hostServices?.login ??
		("login" in backend ? (backend as SessionServicePort & Pick<BackendServices, "login">).login : undefined);
	const subagents =
		hostServices?.subagents ??
		("subagents" in backend
			? (backend as SessionServicePort & Pick<BackendServices, "subagents">).subagents
			: legacy.listSubagents
				? { listAvailable: legacy.listSubagents.bind(backend) }
				: undefined);
	if (!settings || !models || !login || !subagents)
		throw new Error("Settings services are required by the desktop host");
	return { settings, models, login, subagents };
}

/** 设置域：provider 设置 + MCP + 权限门控配置 + 项目信任应答 */
export function registerSettingsIpc(
	backendOrServices: BackendServices | SessionServicePort,
	services?: Pick<BackendServices, "settings" | "models" | "login" | "subagents">,
): void {
	const { settings, models, login, subagents } = resolveSettingsServices(backendOrServices, services);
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
			if (!("translateLiteratureSelection" in backendOrServices)) {
				throw new Error("Literature translation service is unavailable");
			}
			return backendOrServices.translateLiteratureSelection(input as LiteratureTranslateInput);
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
			if (SETTINGS_MUTATIONS.has(method)) assertMainFrame(event, method);
		},
	});
}
