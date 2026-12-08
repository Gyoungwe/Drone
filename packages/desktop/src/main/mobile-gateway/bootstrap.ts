import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { type BackendServices, createLogger, createProjectRoster } from "@drone/backend";
import { channelOf, MobileLinkContract } from "@drone/shared";
import { app } from "electron";
import { ensureDailyDir } from "../daily";
import { bindContract } from "../ipc/bind-contract";
import { assertMainFrame } from "../ipc/caller-guard";
import { createMobileGateway, type MobileGateway } from "./server";

const log = createLogger("mobile-gateway");

const gatewayHolder: { instance: MobileGateway | null; unbindIpc: (() => void) | null } = {
	instance: null,
	unbindIpc: null,
};

/** 同步将主进程发往渲染端的事件扇出至 Mobile Gateway 环形重放缓冲与在线移动端。 */
export function broadcastToMobileGateway(channel: string, payload: unknown): void {
	gatewayHolder.instance?.broadcast(channel, payload);
}

/** 启动主进程 Mobile Gateway 并挂载 MobileLinkContract IPC（供 main/core.ts 调用）。 */
export async function startMobileGateway(
	backendServices: BackendServices,
	sendToRenderer: (channel: string, payload: unknown) => void,
	options: { readonly staticDir?: string } = {},
): Promise<void> {
	await stopMobileGateway();
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(app.getPath("home"), ".pi", "agent");
	const storePath = join(agentDir, "drone", "mobile-gateway.json");
	const staticDir = options.staticDir ?? join(import.meta.dirname, "../renderer");
	const devRendererUrl = process.env.ELECTRON_RENDERER_URL || undefined;
	const roster = createProjectRoster({
		listSessionCwds: async () => (await backendServices.sessions.listAllSessions()).map((s) => s.cwd),
	});

	const gateway = createMobileGateway({
		storePath,
		staticDir,
		devRendererUrl,
		getAllowedRoots: async () => {
			const listed = await roster.list();
			const trustedProjects = listed.projects.filter(
				(root) => backendServices.sessions.getProjectTrust(root).trusted,
			);
			const dailyDir = await ensureDailyDir();
			const resolvedDailyDir = await realpath(dailyDir).catch(() => dailyDir);
			return [
				...new Set([...trustedProjects, join(app.getPath("userData"), "analysis-results"), resolvedDailyDir]),
			];
		},
		onStateChanged: (state) => {
			sendToRenderer(channelOf(MobileLinkContract, "changed"), state);
		},
	});

	gatewayHolder.instance = gateway;
	gatewayHolder.unbindIpc = bindContract(
		MobileLinkContract,
		{
			getState: () => gateway.getState(),
			setPrefs: (patch) => gateway.setPrefs(patch),
			refreshOtp: () => gateway.refreshOtp(),
			revokeDevice: (deviceId) => gateway.revokeDevice(deviceId),
		},
		{
			beforeInvoke: (event, _contract, method) => assertMainFrame(event, "MobileLink", method),
		},
	);

	try {
		const state = await gateway.start();
		log.info("mobile gateway ready", { listening: state.listening, port: state.port });
	} catch (error) {
		log.error("mobile gateway failed to start", error);
	}
}

/** 应用退出时干净销毁 Mobile Gateway 端口与活跃 WebSocket 连接。 */
export async function stopMobileGateway(): Promise<void> {
	gatewayHolder.unbindIpc?.();
	gatewayHolder.unbindIpc = null;
	if (gatewayHolder.instance) {
		const current = gatewayHolder.instance;
		gatewayHolder.instance = null;
		await current.dispose();
	}
}
