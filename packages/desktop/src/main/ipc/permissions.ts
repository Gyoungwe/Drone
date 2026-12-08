import type { BackendServices } from "@drone/backend";
import { PermissionsContract } from "@drone/shared";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame, isMobileCallerEvent } from "./caller-guard";

const PERMISSIONS_MUTATIONS = new Set([
	"respondAsk",
	"respondPermission",
	"setMode",
	"contextManagerSetMode",
	"channelWatchSetEnabled",
	"respondTrust",
	"trustReview",
	"allowedRevoke",
]);

/** 权限与项目信任 IPC：所有写/应答操作经主帧守卫。 */
export function registerPermissionSettingsIpc(
	services: Pick<BackendServices, "sessions" | "permissions" | "approvals">,
	onTrustResponded?: (requestId: string) => void,
): void {
	const { sessions: backend, permissions, approvals } = services;
	const implementation: ContractImplementation<typeof PermissionsContract> = {
		respondAsk: (requestId, response) => backend.respondAsk(requestId, response),
		respondPermission: async (requestId, answer) => {
			await approvals.respond(requestId, answer);
		},
		getConfig: () => permissions.getConfig(),
		getMode: (sessionId) => backend.getSessionPermissionMode(sessionId),
		setMode: (sessionId, mode) => backend.setSessionPermissionMode(sessionId, mode),
		contextManagerGetConfig: () => backend.getContextManagerConfig(),
		contextManagerSetMode: (mode) => backend.setContextManagerMode(mode),
		channelWatchGetConfig: () => backend.getChannelWatchConfig(),
		channelWatchSetEnabled: (enabled) => backend.setChannelWatchEnabled(enabled),
		respondTrust: (requestId, answer) => {
			onTrustResponded?.(requestId);
			return backend.respondTrust(requestId, answer);
		},
		// 信任只读查询与补救：改信任只能经 trustReview 弹出的信任窗，由用户作答
		listPendingPrompts: () => ({
			permissions: approvals.listPending(),
			asks: backend.listPendingAsks(),
			trusts: backend.listPendingTrusts(),
		}),
		trustGet: async (cwd) => backend.getProjectTrust(cwd),
		trustReview: (cwd) => backend.reviewProjectTrust(cwd),
		allowedList: async (cwd) => backend.listProjectAllowed(cwd),
		allowedRevoke: async (cwd, pattern) => backend.revokeProjectAllowed(cwd, pattern),
	};
	bindContract(
		PermissionsContract,
		(event) => ({
			...implementation,
			respondAsk: (requestId, response) => backend.respondAsk(requestId, response, event.sender.id),
			listPendingPrompts: () => ({
				permissions: approvals.listPending(),
				asks: backend.listPendingAsks(event.sender?.id),
				trusts: isMobileCallerEvent(event) ? [] : backend.listPendingTrusts(),
			}),
		}),
		{
			beforeInvoke: (event, _contract, method) => {
				if (PERMISSIONS_MUTATIONS.has(method) || method === "listPendingPrompts") {
					assertMainFrame(event, "Permissions", method);
				}
			},
		},
	);
}
