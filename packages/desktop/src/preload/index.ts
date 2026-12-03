import type { PluginRouteCall, PluginRouteDomain, ZoteroLocalWriteStatus, ZoteroStatus } from "@drone/shared";
import {
	AppContract,
	BackgroundJobsContract,
	BotsContract,
	ComputeContract,
	DecisionModelContract,
	DispatchContract,
	HandoffsContract,
	InstitutionalContract,
	McpContract,
	MemoryContract,
	PackagesContract,
	PermissionsContract,
	type PiApi,
	PluginCredentialsContract,
	PluginDirectoryGrantsContract,
	PluginRoutesContract,
	PluginRuntimeContract,
	ProjectSpaceContract,
	ResourceBriefsContract,
	SessionsContract,
	SettingsContract,
	SubagentsContract,
	UiPluginsContract,
} from "@drone/shared";
import { contextBridge } from "electron";
import { exposeContract } from "./expose-contract";

type InvokeFn = (...args: any[]) => Promise<any>;
const invoke = (client: Record<string, unknown>, method: string): InvokeFn =>
	((...args: any[]) => (client[method] as InvokeFn)(...args)) as InvokeFn;

const { getInfo: getAppInfo, filePreview, resourceOpenExternal, ...appClient } = exposeContract(AppContract);
const pluginRoutesClient = exposeContract(PluginRoutesContract);
const settingsClient = exposeContract(SettingsContract);
const { onLoginEvent: onProviderLoginEvent, ...settingsMethods } = settingsClient;
const permissionsClient = exposeContract(PermissionsContract);
const sessionsClient = exposeContract(SessionsContract);
const subagentsClient = exposeContract(SubagentsContract);
const botsClient = exposeContract(BotsContract);
const handoffsClient = exposeContract(HandoffsContract);
const dispatchClient = exposeContract(DispatchContract);
const packagesClient = exposeContract(PackagesContract);
const institutionalClient = exposeContract(InstitutionalContract);
const memoryClient = exposeContract(MemoryContract);
const mcpClient = exposeContract(McpContract);
const pluginRuntimeClient = exposeContract(PluginRuntimeContract);
const pluginCredentialsClient = exposeContract(PluginCredentialsContract);
const pluginDirectoryGrantsClient = exposeContract(PluginDirectoryGrantsContract);
const backgroundJobsClient = exposeContract(BackgroundJobsContract);
const decisionModelClient = exposeContract(DecisionModelContract);
const uiPluginsClient = exposeContract(UiPluginsContract);
const computeClient = exposeContract(ComputeContract);
const resourceBriefsClient = exposeContract(ResourceBriefsContract);
const projectSpaceClient = exposeContract(ProjectSpaceContract);
/**
 * 中性路由客户端：路由组与域内操作名都由载荷承载，通道只有一条。
 * 宿主只保留操作名清单作为授权边界；域内的 schema 与校验归插件所有。
 */
const routeTo = (domain: PluginRouteDomain) => (route: PluginRouteCall) =>
	pluginRoutesClient.invoke({ ...route, domain });
const pluginRoutesApi = {
	invokeKnowledge: routeTo("knowledge"),
	invokeDaily: routeTo("daily"),
	invokeZotero: routeTo("zotero"),
	/** 宿主自己的技能设置面板直接读 Zotero 状态；插件侧走 invokeZotero 路由。 */
	getZoteroStatus: () => routeTo("zotero")({ operation: "status" }) as Promise<ZoteroStatus>,
	getZoteroLocalWrite: () =>
		routeTo("zotero")({ operation: "localWrite.get" }) as Promise<ZoteroLocalWriteStatus>,
};
const invokeApi = {
	...computeClient,
	...pluginRoutesApi,
	listSessionSubagents: invoke(subagentsClient, "list"),
	dispatchSubagents: invoke(subagentsClient, "dispatch"),
	abortSubagentRun: invoke(subagentsClient, "abort"),
	listSubagentRuns: invoke(subagentsClient, "runs"),
	listBots: botsClient.list,
	getBot: botsClient.get,
	saveBot: botsClient.save,
	copyBuiltinBot: botsClient.copyBuiltin,
	deleteBot: botsClient.remove,
	approveBot: botsClient.approve,
	listBotRuns: botsClient.runs,
	getHandoff: handoffsClient.get,
	listHandoffs: handoffsClient.list,
	markHandoffHandled: handoffsClient.markHandled,
	getSigningStatus: handoffsClient.signingStatus,
	resetSigningKey: handoffsClient.resetSigningKey,
	...packagesClient,
	getInstitutionalStatus: invoke(institutionalClient, "getStatus"),
	saveInstitutionalConfig: invoke(institutionalClient, "saveConfig"),
	openInstitutionalLogin: invoke(institutionalClient, "openLogin"),
	openInstitutionalUrl: invoke(institutionalClient, "openUrl"),
	clearInstitutionalSession: invoke(institutionalClient, "clear"),
	testInstitutionalAccess: invoke(institutionalClient, "testAccess"),
	memoryGetStatus: invoke(memoryClient, "getStatus"),
	memorySetEnabled: invoke(memoryClient, "setEnabled"),
	memoryClear: invoke(memoryClient, "clear"),
	memoryList: invoke(memoryClient, "list"),
	memoryRemove: invoke(memoryClient, "remove"),
	memoryPromote: invoke(memoryClient, "promote"),
	memoryPromoteToKnowledge: invoke(memoryClient, "promoteToKnowledge"),
	memoryEntries: invoke(memoryClient, "entries"),
	memoryCreate: invoke(memoryClient, "create"),
	memoryEdit: invoke(memoryClient, "edit"),
	memoryDelete: invoke(memoryClient, "delete"),
	memoryRevisions: invoke(memoryClient, "revisions"),
	memoryUndo: invoke(memoryClient, "undo"),
	memoryClearProject: invoke(memoryClient, "clearProject"),
	getMcpStatus: invoke(mcpClient, "getStatus"),
	getMcpConfig: invoke(mcpClient, "getConfig"),
	setMcpServerEnabled: invoke(mcpClient, "setServerEnabled"),
	addMcpPreset: invoke(mcpClient, "addPreset"),
	previewMcpManifest: invoke(mcpClient, "previewManifest"),
	addMcpFromManifest: invoke(mcpClient, "addFromManifest"),
	openMcpConfig: invoke(mcpClient, "openConfig"),
	uiPluginsGetConfig: invoke(uiPluginsClient, "getConfig"),
	uiPluginsSetEnabled: invoke(uiPluginsClient, "setEnabled"),
	uiPluginsList: invoke(uiPluginsClient, "list"),
	uiPluginsReadCode: invoke(uiPluginsClient, "readCode"),
	pluginRuntimeInvoke: invoke(pluginRuntimeClient, "invoke"),
	pluginRuntimeCancel: invoke(pluginRuntimeClient, "cancel"),
	pluginRuntimeSelectSession: invoke(pluginRuntimeClient, "selectSession"),
	uiPluginsSetPluginEnabled: invoke(uiPluginsClient, "setPluginEnabled"),
	uiPluginsAssignSlot: invoke(uiPluginsClient, "assignSlot"),
	uiPluginsRebuild: invoke(uiPluginsClient, "rebuild"),
	uiPluginsOpenDir: invoke(uiPluginsClient, "openDir"),
	...settingsMethods,
	getPermissionConfig: permissionsClient.getConfig,
	getPermissionSettings: permissionsClient.load,
	savePermissionSettings: permissionsClient.save,
	resetPermissionSettings: permissionsClient.reset,
	probePermission: permissionsClient.probe,
	getPermissionAuditTail: permissionsClient.auditTail as PiApi["getPermissionAuditTail"],
	openPermissionSettingsLocation: permissionsClient.openLocation,
	respondAsk: permissionsClient.respondAsk,
	respondPermission: permissionsClient.respondPermission,
	getPermissionMode: permissionsClient.getMode,
	setPermissionMode: permissionsClient.setMode,
	getContextManagerConfig: permissionsClient.contextManagerGetConfig,
	setContextManagerMode: permissionsClient.contextManagerSetMode,
	getChannelWatchConfig: permissionsClient.channelWatchGetConfig,
	setChannelWatchEnabled: permissionsClient.channelWatchSetEnabled,
	respondTrust: permissionsClient.respondTrust,
	getProjectTrust: permissionsClient.trustGet,
	reviewProjectTrust: permissionsClient.trustReview,
	listProjectAllowed: permissionsClient.allowedList,
	revokeProjectAllowed: permissionsClient.allowedRevoke,
};

const api: PiApi = {
	...invokeApi,
	...appClient,
	...sessionsClient,
	...pluginCredentialsClient,
	...pluginDirectoryGrantsClient,
	...backgroundJobsClient,
	...decisionModelClient,
	...dispatchClient,
	...resourceBriefsClient,
	...projectSpaceClient,
	getAppInfo,
	previewFile: filePreview as PiApi["previewFile"],
	openResourceExternal: resourceOpenExternal as PiApi["openResourceExternal"],
	pickPath: appClient.pickPath as PiApi["pickPath"],
	htmlPreviewUrl: appClient.htmlPreviewUrl as PiApi["htmlPreviewUrl"],
	getFigureAnnotations: appClient.getFigureAnnotations as PiApi["getFigureAnnotations"],
	// platform：同步值，preload 注入供 renderer 按平台分流 UI
	platform: process.platform,
	onKnowledgeEvent: pluginRoutesClient.onEvent,
	onMcpEvent: mcpClient.onEvent,
	onHandoffChanged: handoffsClient.onChanged,
	onProviderLoginEvent,
	onAskRequest: permissionsClient.onAskRequest,
	onAskResolved: permissionsClient.onAskResolved,
	onUiPluginsEvent: uiPluginsClient.onEvent,
	onPluginRuntimeEvent: pluginRuntimeClient.onEvent,
	onPermissionRequest: permissionsClient.onPermissionRequest,
	onPermissionResolved: permissionsClient.onPermissionResolved,
	onTrustRequest: permissionsClient.onTrustRequest,
};

contextBridge.exposeInMainWorld("pi", api);
