import type { BackendServices, SessionServicePort } from "@drone/backend";
import { installMcpManifest, previewMcpManifest } from "@drone/backend";
import { McpContract } from "@drone/shared";
import { BrowserWindow, shell } from "electron";
import { bindContract, type ContractImplementation } from "./bind-contract";

const DESTRUCTIVE_MUTATIONS = new Set<string>(["removeServer", "removeUserSkill"]);

function assertMainFrame(event: unknown, method: string): void {
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	if (
		!invokeEvent.sender ||
		!BrowserWindow.fromWebContents(invokeEvent.sender) ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	)
		throw new Error(`MCP ${method} requires the application main frame`);
}

/** MCP configuration/status IPC. Contract validation protects renderer input and output shapes. */
export function registerMcpIpc(
	backendOrServices: BackendServices | SessionServicePort,
	services?: Pick<BackendServices, "mcp">,
): void {
	const backend = "sessions" in backendOrServices ? backendOrServices.sessions : backendOrServices;
	const hostServices = services ?? ("sessions" in backendOrServices ? backendOrServices : undefined);
	const legacy = backend as SessionServicePort & {
		setMcpServerEnabled?: BackendServices["mcp"]["setServerEnabled"];
	};
	const mcp =
		hostServices?.mcp ??
		("mcp" in backend ? (backend as SessionServicePort & Pick<BackendServices, "mcp">).mcp : undefined);
	if (!mcp) throw new Error("MCP service is required by the desktop host");
	const implementation: ContractImplementation<typeof McpContract> = {
		getStatus: (...args) => mcp.getStatus(args[0]),
		getConfig: (...args) => mcp.getConfig(args[0]),
		setServerEnabled: (...args) =>
			typeof mcp.setServerEnabled === "function"
				? mcp.setServerEnabled(args[0], args[1], args[2])
				: (legacy.setMcpServerEnabled?.(args[0], args[1], args[2]) ??
					Promise.reject(new Error("MCP toggle service unavailable"))),
		addPreset: (id) => {
			if (typeof mcp.addPreset !== "function")
				return Promise.reject(new Error("MCP preset service unavailable"));
			return mcp.addPreset(id);
		},
		previewManifest: (url) => previewMcpManifest(url, { mcp }),
		addFromManifest: (url, sha256) => installMcpManifest(url, sha256, { mcp }),
		removeServer: (...args) => {
			if (typeof mcp.removeServer !== "function")
				return Promise.reject(new Error("MCP remove service unavailable"));
			return mcp.removeServer(args[0], args[1]);
		},
		removeUserSkill: (...args) => {
			if (typeof mcp.removeUserSkill !== "function")
				return Promise.reject(new Error("Skill remove service unavailable"));
			return mcp.removeUserSkill(args[0], args[1], (targetPath) => shell.trashItem(targetPath));
		},
		openConfig: async (...args) => {
			const config = await mcp.getConfig(args[0]);
			await shell.openPath(config.path);
		},
	};
	bindContract(McpContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (DESTRUCTIVE_MUTATIONS.has(method)) assertMainFrame(event, method);
		},
	});
}
