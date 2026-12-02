import type { BackendServices } from "@drone/backend";
import { channelOf, DispatchContract } from "@drone/shared";
import { BrowserWindow, powerMonitor } from "electron";
import { bindContract, type ContractImplementation } from "./bind-contract";

/** 「看过了」「处理掉一件等你定的事」「给 bot 发消息」「立即试跑」只认应用主窗口主框架（插件框架与其它 webContents 被拒）。 */
const USER_ACTIONS = new Set([
	"markCatchUpSeen",
	"resolveDispatchTask",
	"postChannelMessage",
	"runRoutineNow",
]);

function assertMainFrame(event: unknown, method: string): void {
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	if (
		!invokeEvent.sender ||
		!BrowserWindow.fromWebContents(invokeEvent.sender) ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	)
		throw new Error(`Dispatch ${method} requires the application main frame`);
}

/**
 * 宿主分派器 IPC：留痕分页、追赶摘要、日程预览（只读），两个用户动作，变化整条推给渲染端
 * （`dispatch:dispatchChanged`），以及电源恢复事件的转发。确认 bot 仍走 Bot 页的确认；
 * 模型工具与插件没有通往这里的路径。
 */
export function registerDispatchIpc(
	services: Pick<BackendServices, "bots">,
	send: (channel: string, payload: unknown) => void,
): () => void {
	const dispatch = services.bots.dispatch;
	const implementation: ContractImplementation<typeof DispatchContract> = {
		listDispatchEvents: (query) => dispatch.listEvents(query),
		getCatchUp: () => dispatch.catchUp(),
		markCatchUpSeen: () => dispatch.markSeen(),
		resolveDispatchTask: (taskId) => dispatch.resolve(taskId),
		listUpcomingRuns: (query) => dispatch.upcoming(query),
		postChannelMessage: async (input) => {
			await dispatch.postUserMessage(input);
			return null;
		},
		runRoutineNow: async (routineId) => {
			await dispatch.runRoutineNow(routineId);
			return null;
		},
	};
	const unbind = bindContract(DispatchContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (USER_ACTIONS.has(method)) assertMainFrame(event, method);
		},
	});
	const unsubscribe = dispatch.onEvent((event) =>
		send(channelOf(DispatchContract, "dispatchChanged"), { event }),
	);
	// 电脑从睡眠恢复：后端立即核对一次例行任务（错过的只记次数，不补跑）。
	const onResume = () => void dispatch.resume();
	powerMonitor.on("resume", onResume);
	return () => {
		unbind();
		unsubscribe();
		powerMonitor.off("resume", onResume);
	};
}
