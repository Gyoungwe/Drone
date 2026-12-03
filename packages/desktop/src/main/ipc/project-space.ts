import { type BackendServices, createProjectSpaceService, type ProjectSpaceService } from "@drone/backend";
import { ProjectSpaceContract } from "@drone/shared";
import { BrowserWindow } from "electron";
import { bindContract } from "./bind-contract";

/** 只接受应用主窗口主框架的调用：插件框架、其它 webContents 都到不了项目文件夹里的写入。 */
function assertMainFrame(event: unknown, method: string): void {
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	if (
		!invokeEvent.sender ||
		!BrowserWindow.fromWebContents(invokeEvent.sender) ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	)
		throw new Error(`Project space ${method} requires the application main frame`);
}

/** 课题元数据（项目 .pi/project-space.json）：信任看项目信任现状，默认主机须在主机名册里。 */
export function registerProjectSpaceIpc(
	services: Pick<BackendServices, "sessions" | "computeAdapter">,
	space: ProjectSpaceService = createProjectSpaceService({
		isTrusted: (root) => services.sessions.getProjectTrust(root).trusted,
		listHostIds: async () => (await services.computeAdapter.listHosts()).map((host) => host.id),
		storage: services.sessions.getStorageRegistry(),
	}),
): void {
	bindContract(
		ProjectSpaceContract,
		{
			getProjectMeta: (cwd) => space.get(cwd),
			setProjectMeta: (cwd, patch) => space.set(cwd, patch),
		},
		{
			beforeInvoke: (event, _contract, method) => assertMainFrame(event, method),
		},
	);
}
