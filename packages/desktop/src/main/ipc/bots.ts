import type { BackendServices } from "@drone/backend";
import { BotsContract } from "@drone/shared";
import { BrowserWindow } from "electron";
import { bindContract, type ContractImplementation } from "./bind-contract";

/** 改动 bot 定义与确认状态的方法只接受应用主窗口主框架的调用（插件框架与其它 webContents 被拒）。 */
const MUTATIONS = new Set(["save", "copyBuiltin", "remove", "approve", "createFromProposal"]);

function assertMainFrame(event: unknown, method: string): void {
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	if (
		!invokeEvent.sender ||
		!BrowserWindow.fromWebContents(invokeEvent.sender) ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	)
		throw new Error(`Bots ${method} requires the application main frame`);
}

/**
 * Bot 页 IPC：名册、定义读写、确认、运行索引。确认与保存只能从渲染端的用户操作到达——
 * 模型工具与插件能力都没有通往 BotService 的路径。
 */
export function registerBotsIpc(services: Pick<BackendServices, "bots">): () => void {
	const bots = services.bots;
	const implementation: ContractImplementation<typeof BotsContract> = {
		list: (scope) => bots.list(scope),
		get: (target) => bots.get(target),
		save: (draft) => bots.save(draft),
		copyBuiltin: (id) => bots.copyBuiltin(id),
		remove: (id) => bots.remove(id),
		approve: (input) => bots.approve(input),
		runs: (query) => bots.runs(query),
		createFromProposal: (input) => bots.createFromProposal(input),
	};
	return bindContract(BotsContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (MUTATIONS.has(method)) assertMainFrame(event, method);
		},
	});
}
