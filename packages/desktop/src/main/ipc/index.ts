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
import { BrowserWindow, webContents } from "electron";
import { onResearchSkillUpdateState } from "../research-skill-updater";
import { onUpdateState } from "../updater";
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
import { registerResourceBriefsIpc } from "./resource-briefs";
import { registerSessionsIpc } from "./sessions";
import { registerSettingsIpc } from "./settings";
import { registerSubagentsIpc } from "./subagents";

/** 向 renderer 推事件（backend 事件转发 + 更新状态共用） */
export function sendToRenderer(channel: string, payload: unknown): void {
	const window = BrowserWindow.getAllWindows()[0];
	if (window && !window.isDestroyed()) {
		window.webContents.send(channel, payload);
	}
}

/** Question events use the original approving window, including completion after cancellation. */
export function createSessionQuestionTransport(ownerId: number) {
	return {
		ownerId,
		send: (request: AskRequest): boolean => {
			const contents = webContents.fromId(ownerId);
			if (!contents || contents.isDestroyed()) return false;
			contents.send(channelOf(PermissionsContract, "askRequest"), request);
			return true;
		},
		resolved: (result: AskResolved): void => {
			const contents = webContents.fromId(ownerId);
			if (contents && !contents.isDestroyed()) {
				contents.send(channelOf(PermissionsContract, "askResolved"), result);
			}
		},
	};
}

/**
 * IPC 注册组合入口：按域拆在 ./sessions ./settings ./permissions ./subagents ./packages ./app ./ui-plugins 等文件，
 * 这里只做拼装 + backend/updater 事件转发到 renderer。
 */
export function registerIpc(backendServices: BackendServices): void {
	registerSessionsIpc(backendServices);
	registerSettingsIpc(backendServices);
	registerMcpIpc(backendServices);
	registerPermissionSettingsIpc(backendServices);
	registerSubagentsIpc(backendServices);
	registerBotsIpc(backendServices);
	registerHandoffsIpc(backendServices, sendToRenderer);
	registerDispatchIpc(backendServices, sendToRenderer);
	registerItemsIpc(backendServices, sendToRenderer);
	registerKnowledgeReadIpc(backendServices);
	registerComputeIpc(backendServices, sendToRenderer);
	registerPackagesIpc(backendServices);
	registerAppIpc();
	registerInstitutionalIpc(backendServices);
	registerExtensionCredentialsIpc(backendServices);
	registerMemoryIpc(backendServices);
	registerBackgroundJobsIpc(backendServices);
	registerDecisionModelIpc(backendServices);
	registerResourceBriefsIpc(backendServices);
	registerProjectSpaceIpc(backendServices);
	forwardSessionEvents(backendServices.sessions);
	onUpdateState((state) => {
		sendToRenderer(channelOf(AppContract, "updateEvent"), state);
	});
	onResearchSkillUpdateState((state) => {
		sendToRenderer(channelOf(AppContract, "researchSkillUpdateEvent"), state);
	});
}

function forwardSessionEvents(sessions: BackendServices["sessions"]): void {
	sessions.onEvent((sessionId, event) => {
		sendToRenderer(channelOf(SessionsContract, "event"), { sessionId, event });
	});
	sessions.onAskRequest((req: AskRequest) => {
		sendToRenderer(channelOf(PermissionsContract, "askRequest"), req);
	});
	sessions.onPermissionRequest((req: PermissionRequest) => {
		sendToRenderer(channelOf(PermissionsContract, "permissionRequest"), req);
	});
	// 权限裁决也回投渲染端，桌面卡片要同步撤掉
	sessions.onPermissionResolved((result: PermissionResolved) => {
		sendToRenderer(channelOf(PermissionsContract, "permissionResolved"), result);
	});
	sessions.onTrustRequest((req: TrustRequest) => {
		sendToRenderer(channelOf(PermissionsContract, "trustRequest"), req);
	});
	sessions.onLoginEvent((payload) => {
		sendToRenderer(channelOf(SettingsContract, "loginEvent"), payload);
	});
	sessions.onMcpStatus((cwd, status) => {
		sendToRenderer(channelOf(McpContract, "event"), { cwd, status });
	});
}
