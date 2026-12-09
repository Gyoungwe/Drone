import { AppContract } from "./app";
import { BackgroundJobsContract } from "./background-jobs";
import { BotsContract } from "./bots";
import { ComputeContract } from "./compute";
import { DecisionModelContract } from "./decision-model";
import { type ClientOf, channelOf, type DomainContract } from "./define";
import { DispatchContract } from "./dispatch";
import { ExtensionCredentialsContract } from "./extension-credentials";
import { HandoffsContract } from "./handoffs";
import type { PiApi } from "./index";
import { InstitutionalContract } from "./institutional";
import { ItemsContract } from "./items";
import { KnowledgeReadContract } from "./knowledge-read";
import { McpContract } from "./mcp";
import { MemoryContract } from "./memory";
import { MobileLinkContract } from "./mobile-link";
import { PackagesContract } from "./packages";
import { PermissionsContract } from "./permissions";
import { ProjectSpaceContract } from "./project-space";
import { QuotaContract } from "./quota";
import { ResourceBriefsContract } from "./resource-briefs";
import { SessionsContract } from "./sessions";
import { SettingsContract } from "./settings";
import { SubagentsContract } from "./subagents";
import { WorkspaceFilesContract } from "./workspace-files";

export interface IpcTransportLike {
	invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
	on: (channel: string, listener: (event: unknown, payload: unknown) => void) => unknown;
	removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) => unknown;
}

/**
 * main 的 bindContract 在参数 / 结果未通过 schema 时 resolve 一个错误信封（不是 reject）。
 * 在这里统一转成 reject：调用方的 try/catch 才能拦住，界面不会把它当成功（PITFALLS 四）。
 */
export function isHostApiValidationEnvelope(value: unknown): value is { code: string; detail: string } {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		(record.code === "invalid_arguments" || record.code === "invalid_result") &&
		record.source === "app" &&
		typeof record.titleKey === "string" &&
		record.titleKey.startsWith("error.title.") &&
		typeof record.detail === "string"
	);
}

export class HostApiValidationFailure extends Error {
	readonly code: string;
	constructor(envelope: { code: string; detail: string }) {
		super(envelope.detail);
		this.name = "HostApiValidationFailure";
		this.code = envelope.code;
	}
}

function eventClientName(name: string): string {
	return name.startsWith("on") ? name : `on${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/** Build a typed invoke + event client for a single host domain contract. */
export function createContractClient<TContract extends DomainContract>(
	contract: TContract,
	ipc: IpcTransportLike,
): ClientOf<TContract> {
	const api: Record<string, unknown> = {};
	for (const methodName of Object.keys(contract.methods)) {
		const channel = channelOf(contract, methodName);
		api[methodName] = async (...args: unknown[]) => {
			const result = await ipc.invoke(channel, ...args);
			if (isHostApiValidationEnvelope(result)) throw new HostApiValidationFailure(result);
			return result;
		};
	}
	for (const eventName of Object.keys(contract.events)) {
		const channel = channelOf(contract, eventName);
		api[eventClientName(eventName)] = (callback: (payload: unknown) => void) => {
			const listener = (_event: unknown, payload: unknown) => callback(payload);
			ipc.on(channel, listener);
			return () => {
				ipc.removeListener(channel, listener);
			};
		};
	}
	return api as ClientOf<TContract>;
}

function buildWorkflowAliases(ipc: IpcTransportLike) {
	const knowledgeRead = createContractClient(KnowledgeReadContract, ipc);
	const subagents = createContractClient(SubagentsContract, ipc);
	const bots = createContractClient(BotsContract, ipc);
	const handoffs = createContractClient(HandoffsContract, ipc);
	const items = createContractClient(ItemsContract, ipc);
	return {
		knowledgeRead: knowledgeRead.query,
		knowledgeAct: knowledgeRead.act,
		listSessionSubagents: subagents.list,
		dispatchSubagents: subagents.dispatch,
		abortSubagentRun: subagents.abort,
		listSubagentRuns: subagents.runs,
		listBots: bots.list,
		getBot: bots.get,
		saveBot: bots.save,
		copyBuiltinBot: bots.copyBuiltin,
		deleteBot: bots.remove,
		approveBot: bots.approve,
		listBotRuns: bots.runs,
		createBotFromProposal: bots.createFromProposal,
		updateBotCapabilities: bots.updateCapabilities,
		resetBotCapabilities: bots.resetCapabilities,
		listItems: items.listItems,
		getItem: items.getItem,
		answerItem: items.answerItem,
		closeItem: items.closeItem,
		listWaits: items.listWaits,
		cancelWait: items.cancelWait,
		triggerWaitNow: items.triggerWaitNow,
		updateWait: items.updateWait,
		onItemsChanged: items.onChanged,
		getHandoff: handoffs.get,
		listHandoffs: handoffs.list,
		markHandoffHandled: handoffs.markHandled,
		onHandoffChanged: handoffs.onChanged,
	};
}

function buildCapabilityAliases(ipc: IpcTransportLike) {
	const institutional = createContractClient(InstitutionalContract, ipc);
	const extCreds = createContractClient(ExtensionCredentialsContract, ipc);
	const memory = createContractClient(MemoryContract, ipc);
	const mcp = createContractClient(McpContract, ipc);
	return {
		getZoteroStatus: extCreds.zoteroStatus,
		getExtensionCredentialStatus: extCreds.status,
		saveZoteroCredential: extCreds.saveZotero,
		saveWebdavCredential: extCreds.saveWebdav,
		clearWebdavCredential: extCreds.clearWebdav,
		getInstitutionalStatus: institutional.getStatus,
		saveInstitutionalConfig: institutional.saveConfig,
		openInstitutionalLogin: institutional.openLogin,
		openInstitutionalUrl: institutional.openUrl,
		clearInstitutionalSession: institutional.clear,
		testInstitutionalAccess: institutional.testAccess,
		memoryClear: memory.clear,
		memoryEntries: memory.entries,
		memoryCreate: memory.create,
		memoryEdit: memory.edit,
		memoryDelete: memory.delete,
		memoryUndo: memory.undo,
		memoryClearProject: memory.clearProject,
		memoryFindBySource: memory.findBySource,
		getMcpStatus: mcp.getStatus,
		getMcpConfig: mcp.getConfig,
		setMcpServerEnabled: mcp.setServerEnabled,
		addMcpPreset: mcp.addPreset,
		previewMcpManifest: mcp.previewManifest,
		addMcpFromManifest: mcp.addFromManifest,
		removeMcpServer: mcp.removeServer,
		removeUserSkill: mcp.removeUserSkill,
		openMcpConfig: mcp.openConfig,
		onMcpEvent: mcp.onEvent,
	};
}

function buildPermissionAliases(ipc: IpcTransportLike) {
	const permissions = createContractClient(PermissionsContract, ipc);
	return {
		getPermissionConfig: permissions.getConfig,
		respondAsk: permissions.respondAsk,
		respondPermission: permissions.respondPermission,
		getPermissionMode: permissions.getMode,
		setPermissionMode: permissions.setMode,
		getContextManagerConfig: permissions.contextManagerGetConfig,
		setContextManagerMode: permissions.contextManagerSetMode,
		getChannelWatchConfig: permissions.channelWatchGetConfig,
		setChannelWatchEnabled: permissions.channelWatchSetEnabled,
		respondTrust: permissions.respondTrust,
		listPendingPrompts: permissions.listPendingPrompts,
		getProjectTrust: permissions.trustGet,
		reviewProjectTrust: permissions.trustReview,
		listProjectAllowed: permissions.allowedList,
		revokeProjectAllowed: permissions.allowedRevoke,
		onAskRequest: permissions.onAskRequest,
		onAskResolved: permissions.onAskResolved,
		onPermissionRequest: permissions.onPermissionRequest,
		onPermissionResolved: permissions.onPermissionResolved,
		onTrustRequest: permissions.onTrustRequest,
	};
}

/**
 * Construct a complete `window.pi` client over any IPC-compatible transport
 * (Electron `ipcRenderer` on desktop or WebSocket bridge on mobile).
 */
export function createPiClient(ipc: IpcTransportLike, platform: PiApi["platform"]): PiApi {
	const {
		getInfo: getAppInfo,
		filePreview,
		resourceOpenExternal,
		...appClient
	} = createContractClient(AppContract, ipc);
	const { onLoginEvent: onProviderLoginEvent, ...settingsMethods } = createContractClient(
		SettingsContract,
		ipc,
	);
	return {
		...createContractClient(ComputeContract, ipc),
		...createContractClient(PackagesContract, ipc),
		...settingsMethods,
		...buildWorkflowAliases(ipc),
		...buildCapabilityAliases(ipc),
		...buildPermissionAliases(ipc),
		...appClient,
		...createContractClient(SessionsContract, ipc),
		...createContractClient(BackgroundJobsContract, ipc),
		...createContractClient(DecisionModelContract, ipc),
		...createContractClient(DispatchContract, ipc),
		...createContractClient(ResourceBriefsContract, ipc),
		...createContractClient(ProjectSpaceContract, ipc),
		...createContractClient(QuotaContract, ipc),
		...createContractClient(WorkspaceFilesContract, ipc),
		mobileLink: createContractClient(MobileLinkContract, ipc),
		getAppInfo,
		previewFile: filePreview as PiApi["previewFile"],
		openResourceExternal: resourceOpenExternal as PiApi["openResourceExternal"],
		pickPath: appClient.pickPath as PiApi["pickPath"],
		htmlPreviewUrl: appClient.htmlPreviewUrl as PiApi["htmlPreviewUrl"],
		getFigureAnnotations: appClient.getFigureAnnotations as PiApi["getFigureAnnotations"],
		platform,
		onProviderLoginEvent,
	};
}
