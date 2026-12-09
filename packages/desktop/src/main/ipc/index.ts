import type { BackendServices } from "@drone/backend";
import type {
	AskRequest,
	AskResolved,
	PermissionRequest,
	PermissionResolved,
	TrustRequest,
} from "@drone/shared";
import {
	AppContract,
	channelOf,
	McpContract,
	PermissionsContract,
	SessionsContract,
	SettingsContract,
} from "@drone/shared";
import type { CoreBootContext } from "../core-update/types";
import { broadcastToMobileGateway } from "../mobile-gateway/bootstrap";
import { onResearchSkillUpdateState, setResearchSkillReloadHandler } from "../research-skill-updater";
import { onUpdateState } from "../updater";
import { getAppWindows } from "../window";
import { registerAppIpc } from "./app";
import { registerBackgroundJobsIpc } from "./background-jobs";
import { registerBotsIpc } from "./bots";
import { registerComputeIpc } from "./compute";
import { registerDecisionModelIpc } from "./decision-model";
import { registerDispatchIpc } from "./dispatch";
import { registerExtensionCredentialsIpc } from "./extension-credentials";
import { registerHandoffsIpc } from "./handoffs";
import { registerInstitutionalIpc } from "./institutional";
import { registerItemsIpc } from "./items";
import { registerKnowledgeReadIpc } from "./knowledge-read";
import { registerMcpIpc } from "./mcp";
import { registerMemoryIpc } from "./memory";
import { registerPackagesIpc } from "./packages";
import { registerPermissionSettingsIpc } from "./permissions";
import { registerProjectSpaceIpc } from "./project-space";
import { registerQuotaIpc } from "./quota";
import { registerResourceBriefsIpc } from "./resource-briefs";
import { registerSessionsIpc } from "./sessions";
import { registerSettingsIpc } from "./settings";
import { registerSubagentsIpc } from "./subagents";
import { registerWorkspaceFilesIpc } from "./workspace-files";

/** 向 renderer 推事件（backend 事件转发 + 更新状态共用） */
export function sendToRenderer(channel: string, payload: unknown): void {
	const window = getAppWindows()[0];
	if (window && !window.isDestroyed()) {
		window.webContents.send(channel, payload);
	}
	broadcastToMobileGateway(channel, payload);
}

/**
 * IPC 注册组合入口：按域拆在 ./sessions ./settings ./permissions ./subagents ./packages ./app 等文件，
 * 这里只做拼装 + backend/updater 事件转发到 renderer。
 */
export function registerIpc(
	backendServices: BackendServices,
	coreCtx?: Pick<CoreBootContext, "coreVersion" | "shellVersion" | "source" | "shellAbi">,
	onTrustResponded?: (requestId: string) => void,
): void {
	registerSessionsIpc(backendServices);
	registerSettingsIpc(backendServices);
	registerMcpIpc(backendServices);
	registerPermissionSettingsIpc(backendServices, onTrustResponded);
	registerSubagentsIpc(backendServices);
	registerBotsIpc(backendServices);
	registerHandoffsIpc(backendServices, sendToRenderer);
	registerDispatchIpc(backendServices, sendToRenderer);
	registerItemsIpc(backendServices, sendToRenderer);
	registerKnowledgeReadIpc(backendServices);
	registerComputeIpc(backendServices, sendToRenderer);
	const reloadSessions = backendServices.sessions.reloadMcpSessions
		? () => backendServices.sessions.reloadMcpSessions?.() ?? Promise.resolve()
		: undefined;
	registerPackagesIpc(backendServices, reloadSessions);
	registerAppIpc(coreCtx, reloadSessions);
	registerInstitutionalIpc(backendServices);
	registerExtensionCredentialsIpc(backendServices);
	registerMemoryIpc(backendServices);
	registerBackgroundJobsIpc(backendServices);
	registerDecisionModelIpc(backendServices, sendToRenderer);
	registerResourceBriefsIpc(backendServices);
	registerProjectSpaceIpc(backendServices);
	registerQuotaIpc();
	registerWorkspaceFilesIpc();
	forwardSessionEvents(backendServices.sessions, backendServices.approvals);
	onUpdateState((state) => {
		sendToRenderer(channelOf(AppContract, "updateEvent"), state);
	});
	setResearchSkillReloadHandler(reloadSessions ?? null);
	onResearchSkillUpdateState((state) => {
		sendToRenderer(channelOf(AppContract, "researchSkillUpdateEvent"), state);
	});
}

export function forwardSessionEvents(
	sessions: Pick<
		BackendServices["sessions"],
		"onEvent" | "onAskRequest" | "onAskResolved" | "onTrustRequest" | "onLoginEvent" | "onMcpStatus"
	>,
	approvals: Pick<BackendServices["approvals"], "onRequest" | "onResolved">,
	emit: (channel: string, payload: unknown) => void = sendToRenderer,
): void {
	sessions.onEvent((sessionId, event) => {
		emit(channelOf(SessionsContract, "event"), { sessionId, event });
	});
	sessions.onAskRequest((req: AskRequest) => {
		emit(channelOf(PermissionsContract, "askRequest"), req);
	});
	sessions.onAskResolved?.((result: AskResolved) => {
		emit(channelOf(PermissionsContract, "askResolved"), result);
	});
	approvals.onRequest((req: PermissionRequest) => {
		emit(channelOf(PermissionsContract, "permissionRequest"), req);
	});
	// 权限裁决也回投渲染端，桌面卡片要同步撤掉
	approvals.onResolved((result: PermissionResolved) => {
		emit(channelOf(PermissionsContract, "permissionResolved"), result);
	});
	sessions.onTrustRequest((req: TrustRequest) => {
		emit(channelOf(PermissionsContract, "trustRequest"), req);
	});
	sessions.onLoginEvent((payload) => {
		emit(channelOf(SettingsContract, "loginEvent"), payload);
	});
	sessions.onMcpStatus((cwd, status) => {
		emit(channelOf(McpContract, "event"), { cwd, status });
	});
}
