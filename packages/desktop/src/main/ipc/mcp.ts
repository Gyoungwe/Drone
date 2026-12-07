import type { BackendServices } from "@drone/backend";
import { installMcpManifest, previewMcpManifest } from "@drone/backend";
import { McpContract } from "@drone/shared";
import { shell } from "electron";
import { systemFetch } from "../system-fetch";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

const MCP_MUTATIONS = new Set<string>([
	"setServerEnabled",
	"addPreset",
	"previewManifest",
	"addFromManifest",
	"removeServer",
	"removeUserSkill",
	"openConfig",
]);

/** MCP configuration/status IPC. Contract validation protects renderer input and output shapes. */
export function registerMcpIpc(services: Pick<BackendServices, "mcp">): void {
	const { mcp } = services;
	const implementation: ContractImplementation<typeof McpContract> = {
		getStatus: (...args) => mcp.getStatus(args[0]),
		getConfig: (...args) => mcp.getConfig(args[0]),
		setServerEnabled: (...args) => mcp.setServerEnabled(args[0], args[1], args[2]),
		addPreset: (id) => {
			if (typeof mcp.addPreset !== "function")
				return Promise.reject(new Error("MCP preset service unavailable"));
			return mcp.addPreset(id);
		},
		previewManifest: (url) => previewMcpManifest(url, { mcp, fetcher: systemFetch }),
		addFromManifest: (url, sha256) => installMcpManifest(url, sha256, { mcp, fetcher: systemFetch }),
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
			if (MCP_MUTATIONS.has(method)) assertMainFrame(event, "MCP", method);
		},
	});
}
