import type { BackendServices } from "@drone/backend";
import { channelOf, HandoffsContract } from "@drone/shared";
import { BrowserWindow } from "electron";
import { bindContract, type ContractImplementation } from "./bind-contract";

/** 用户动作（标为已处理、重置签名密钥）只认应用主窗口主框架。 */
const USER_ACTIONS = new Set(["markHandled", "resetSigningKey"]);

function assertMainFrame(event: unknown, method: string): void {
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	if (
		!invokeEvent.sender ||
		!BrowserWindow.fromWebContents(invokeEvent.sender) ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	)
		throw new Error(`Handoffs ${method} requires the application main frame`);
}

/**
 * 交接记录 IPC：按运行 id 取、按 bot / 父会话分页列出、签名状态（只读），交接变化整条推给渲染端
 * （`handoffs:changed`）；用户把回报标为已处理、重置签名密钥（只认主框架）。标记闸门引用只在后端做，不经 IPC。
 */
export function registerHandoffsIpc(
	services: Pick<BackendServices, "bots">,
	send: (channel: string, payload: unknown) => void,
): () => void {
	const handoffs = services.bots.handoffs;
	const implementation: ContractImplementation<typeof HandoffsContract> = {
		get: (runId) => handoffs.get(runId),
		list: (query) => handoffs.list(query),
		markHandled: (runId) => handoffs.markHandled(runId),
		signingStatus: () => services.bots.signingStatus(),
		resetSigningKey: () => services.bots.resetSigningKey(),
	};
	const unbind = bindContract(HandoffsContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (USER_ACTIONS.has(method)) assertMainFrame(event, method);
		},
	});
	const unsubscribe = handoffs.onChanged((handoff) =>
		send(channelOf(HandoffsContract, "changed"), { handoff }),
	);
	return () => {
		unbind();
		unsubscribe();
	};
}
