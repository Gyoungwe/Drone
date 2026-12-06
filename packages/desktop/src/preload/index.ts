import {
	AppContract,
	BackgroundJobsContract,
	BotsContract,
	ComputeContract,
	DecisionModelContract,
	DispatchContract,
	ExtensionCredentialsContract,
	HandoffsContract,
	InstitutionalContract,
	ItemsContract,
	KnowledgeReadContract,
	McpContract,
	MemoryContract,
	PackagesContract,
	PermissionsContract,
	type PiApi,
	ProjectSpaceContract,
	ResourceBriefsContract,
	SessionsContract,
	SettingsContract,
	SubagentsContract,
} from "@drone/shared";
import { contextBridge } from "electron";
import { exposeContract } from "./expose-contract";

type InvokeFn = (...args: any[]) => Promise<any>;
const invoke = (client: Record<string, unknown>, method: string): InvokeFn =>
	((...args: any[]) => (client[method] as InvokeFn)(...args)) as InvokeFn;

const { getInfo: getAppInfo, filePreview, resourceOpenExternal, ...appClient } = exposeContract(AppContract);
const knowledgeReadClient = exposeContract(KnowledgeReadContract);
const settingsClient = exposeContract(SettingsContract);
const { onLoginEvent: onProviderLoginEvent, ...settingsMethods } = settingsClient;
const permissionsClient = exposeContract(PermissionsContract);
const sessionsClient = exposeContract(SessionsContract);
const subagentsClient = exposeContract(SubagentsContract);
const botsClient = exposeContract(BotsContract);
const handoffsClient = exposeContract(HandoffsContract);
const dispatchClient = exposeContract(DispatchContract);
const itemsClient = exposeContract(ItemsContract);
const packagesClient = exposeContract(PackagesContract);
const institutionalClient = exposeContract(InstitutionalContract);
const extensionCredentialsClient = exposeContract(ExtensionCredentialsContract);
const memoryClient = exposeContract(MemoryContract);
const mcpClient = exposeContract(McpContract);
const backgroundJobsClient = exposeContract(BackgroundJobsContract);
const decisionModelClient = exposeContract(DecisionModelContract);
const computeClient = exposeContract(ComputeContract);
const resourceBriefsClient = exposeContract(ResourceBriefsContract);
const projectSpaceClient = exposeContract(ProjectSpaceContract);
const invokeApi = {
	...computeClient,
	knowledgeRead: invoke(knowledgeReadClient, "query"),
	getZoteroStatus: invoke(extensionCredentialsClient, "zoteroStatus"),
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
	createBotFromProposal: botsClient.createFromProposal,
	listItems: itemsClient.listItems,
	getItem: itemsClient.getItem,
	answerItem: itemsClient.answerItem,
	closeItem: itemsClient.closeItem,
	listWaits: itemsClient.listWaits,
	cancelWait: itemsClient.cancelWait,
	triggerWaitNow: itemsClient.triggerWaitNow,
	updateWait: itemsClient.updateWait,
	onItemsChanged: itemsClient.onChanged,
	getHandoff: handoffsClient.get,
	listHandoffs: handoffsClient.list,
	markHandoffHandled: handoffsClient.markHandled,
	...packagesClient,
	getExtensionCredentialStatus: invoke(extensionCredentialsClient, "status"),
	saveZoteroCredential: invoke(extensionCredentialsClient, "saveZotero"),
	saveWebdavCredential: invoke(extensionCredentialsClient, "saveWebdav"),
	clearWebdavCredential: invoke(extensionCredentialsClient, "clearWebdav"),
	getInstitutionalStatus: invoke(institutionalClient, "getStatus"),
	saveInstitutionalConfig: invoke(institutionalClient, "saveConfig"),
	openInstitutionalLogin: invoke(institutionalClient, "openLogin"),
	openInstitutionalUrl: invoke(institutionalClient, "openUrl"),
	clearInstitutionalSession: invoke(institutionalClient, "clear"),
	testInstitutionalAccess: invoke(institutionalClient, "testAccess"),
	memoryClear: invoke(memoryClient, "clear"),
	memoryEntries: invoke(memoryClient, "entries"),
	memoryCreate: invoke(memoryClient, "create"),
	memoryEdit: invoke(memoryClient, "edit"),
	memoryDelete: invoke(memoryClient, "delete"),
	memoryUndo: invoke(memoryClient, "undo"),
	memoryClearProject: invoke(memoryClient, "clearProject"),
	memoryFindBySource: invoke(memoryClient, "findBySource"),
	getMcpStatus: invoke(mcpClient, "getStatus"),
	getMcpConfig: invoke(mcpClient, "getConfig"),
	setMcpServerEnabled: invoke(mcpClient, "setServerEnabled"),
	addMcpPreset: invoke(mcpClient, "addPreset"),
	previewMcpManifest: invoke(mcpClient, "previewManifest"),
	addMcpFromManifest: invoke(mcpClient, "addFromManifest"),
	removeMcpServer: invoke(mcpClient, "removeServer"),
	removeUserSkill: invoke(mcpClient, "removeUserSkill"),
	openMcpConfig: invoke(mcpClient, "openConfig"),
	...settingsMethods,
	getPermissionConfig: permissionsClient.getConfig,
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
	onMcpEvent: mcpClient.onEvent,
	onHandoffChanged: handoffsClient.onChanged,
	onProviderLoginEvent,
	onAskRequest: permissionsClient.onAskRequest,
	onAskResolved: permissionsClient.onAskResolved,
	onPermissionRequest: permissionsClient.onPermissionRequest,
	onPermissionResolved: permissionsClient.onPermissionResolved,
	onTrustRequest: permissionsClient.onTrustRequest,
};

contextBridge.exposeInMainWorld("pi", api);
