import type { BackendServices } from "@drone/backend";
import { MEMORY_USER_MUTATIONS, MemoryContract } from "@drone/shared";
import { BrowserWindow } from "electron";
import { bindContract, type ContractImplementation } from "./bind-contract";

/** 记忆页的改动类方法只接受应用主窗口主框架的调用（插件框架与其它 webContents 被拒）。 */
const MUTATIONS = new Set<string>(MEMORY_USER_MUTATIONS);

function assertMainFrame(event: unknown, method: string): void {
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	if (
		!invokeEvent.sender ||
		!BrowserWindow.fromWebContents(invokeEvent.sender) ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	)
		throw new Error(`Memory ${method} requires the application main frame`);
}

/**
 * 记忆 IPC：观察记忆的七个设置方法（按项目目录读状态、开关、清空、列表、删除、提升），
 * 加上记忆页（T661）的列条目、用户编辑删除、改动记录、撤销、清空。操作者一律是用户。
 */
export function registerMemoryIpc(services: Pick<BackendServices, "memory">): () => void {
	const memory = services.memory;
	const implementation: ContractImplementation<typeof MemoryContract> = {
		getStatus: (cwd) => memory.getStatus(cwd),
		setEnabled: (cwd, enabled) => memory.setEnabled(cwd, enabled),
		clear: (cwd) => memory.clear(cwd),
		list: (cwd) => memory.list(cwd),
		remove: (cwd, id) => memory.remove(cwd, id),
		promote: (cwd, id) => memory.promote(cwd, id),
		promoteToKnowledge: (cwd, id) => memory.promoteToKnowledge(cwd, id),
		entries: (cwd) => memory.entries(cwd),
		create: (cwd, input) => memory.create(cwd, input),
		edit: (cwd, ref, patch) => memory.edit(cwd, ref, patch),
		delete: (cwd, ref) => memory.delete(cwd, ref),
		revisions: (cwd, page) => memory.revisions(cwd, page),
		undo: (cwd, revisionId) => memory.undo(cwd, revisionId),
		clearProject: (cwd, options) => memory.clearProject(cwd, options),
	};
	return bindContract(MemoryContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (MUTATIONS.has(method)) assertMainFrame(event, method);
		},
	});
}
