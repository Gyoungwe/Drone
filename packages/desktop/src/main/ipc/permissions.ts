import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { BackendServices, SessionServicePort } from "@drone/backend";
import { PermissionsContract } from "@drone/shared";
import { shell } from "electron";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

const PERMISSIONS_MUTATIONS = new Set([
	"save",
	"reset",
	"respondAsk",
	"respondPermission",
	"setMode",
	"contextManagerSetMode",
	"channelWatchSetEnabled",
	"respondTrust",
	"trustReview",
	"allowedRevoke",
	"openLocation",
]);

/**
 * 设置 → 权限 面板：编辑全局 permissions.json。读 / 校验 / 原子写 / 试算 / 审计尾部全在 backend
 * （permissions/settings.ts），这里只透传 + 用 shell 定位文件（不存在时打开所在目录）。
 */
export function registerPermissionSettingsIpc(
	backendOrServices: SessionServicePort | BackendServices,
	onAskResolved?: (requestId: string) => void,
): void {
	const backend = "sessions" in backendOrServices ? backendOrServices.sessions : backendOrServices;
	const permissions =
		"sessions" in backendOrServices
			? backendOrServices.permissions
			: "permissions" in backend
				? (backend as SessionServicePort & Pick<BackendServices, "permissions">).permissions
				: undefined;
	if (!permissions) throw new Error("Permission service is required by the desktop host");
	const implementation: ContractImplementation<typeof PermissionsContract> = {
		load: () => permissions.getSettings(),
		save: (input) => permissions.saveSettings(input),
		reset: () => permissions.resetSettings(),
		probe: (input) => permissions.probe(input),
		auditTail: (...args) => permissions.getAuditTail(...args),
		respondAsk: (requestId, response) => backend.respondAsk(requestId, response),
		respondPermission: async (requestId, answer) => {
			await backend.respondPermission(requestId, answer);
		},
		getConfig: () => permissions.getConfig(),
		getMode: (sessionId) => backend.getSessionPermissionMode(sessionId),
		setMode: (sessionId, mode) => backend.setSessionPermissionMode(sessionId, mode),
		contextManagerGetConfig: () => backend.getContextManagerConfig(),
		contextManagerSetMode: (mode) => backend.setContextManagerMode(mode),
		channelWatchGetConfig: () => backend.getChannelWatchConfig(),
		channelWatchSetEnabled: (enabled) => backend.setChannelWatchEnabled(enabled),
		respondTrust: (requestId, answer) => backend.respondTrust(requestId, answer),
		// 信任只读查询与补救：改信任只能经 trustReview 弹出的信任窗，由用户作答
		trustGet: async (cwd) => backend.getProjectTrust(cwd),
		trustReview: (cwd) => backend.reviewProjectTrust(cwd),
		allowedList: async (cwd) => backend.listProjectAllowed(cwd),
		allowedRevoke: async (cwd, pattern) => backend.revokeProjectAllowed(cwd, pattern),
		openLocation: async () => {
			const { path } = permissions.getSettings();
			if (existsSync(path)) {
				shell.showItemInFolder(path);
				return;
			}
			const error = await shell.openPath(dirname(path));
			if (error) throw new Error(error);
		},
	};
	bindContract(
		PermissionsContract,
		(event) => ({
			...implementation,
			respondAsk: (requestId, response) => {
				const accepted = backend.respondAsk(requestId, response, event.sender.id);
				if (accepted) onAskResolved?.(requestId);
				return accepted;
			},
		}),
		{
			beforeInvoke: (event, _contract, method) => {
				if (PERMISSIONS_MUTATIONS.has(method)) assertMainFrame(event, "Permissions", method);
			},
		},
	);
}
