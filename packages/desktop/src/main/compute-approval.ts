import { BrowserWindow } from "electron";
import { showHostPromptSheet } from "./ui-plugins/window-sheets";

/** 远程操作的名称（确认窗标题） */
const LABELS: Record<string, string> = {
	probe_host: "检查远程主机环境",
	submit_job: "提交科研计算任务",
	get_logs: "读取任务日志",
	cancel_job: "取消科研计算任务",
	open_terminal: "打开远程终端",
	write_terminal: "向远程终端发送内容",
	close_terminal: "关闭远程终端",
};

export interface ComputeOperation {
	kind: string;
	hostId?: string;
	jobId?: string;
	terminalId?: string;
}

/**
 * The compute adapter deliberately fails closed when no host approval bridge is
 * supplied. Desktop is the host that can actually show that approval, so the
 * bridge lives here instead of silently granting remote effects in the backend.
 * Local fixture jobs are side-effect free with respect to another machine and
 * proceed without interrupting the demo path.
 *
 * 确认走宿主独立授权窗（产品弹窗样式，挂在当前主窗口上、与其它宿主对话框排队）：
 * 不再弹无归属的系统框——那是整个应用模态，会把主进程卡住直到作答。没有窗口时按取消处理。
 */
export async function authorizeComputeOperation(operation: ComputeOperation): Promise<void> {
	if (operation.hostId === "local") return;
	const target = operation.hostId ?? operation.jobId ?? operation.terminalId ?? "selected host";
	const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	const approved = window
		? await showHostPromptSheet(window, {
				kind: "确认远程操作",
				title: LABELS[operation.kind] ?? "执行远程操作",
				detail: `目标：${target}\n\n这次确认只覆盖当前一次操作。任务的工作目录、版本和资源限制仍由计算任务契约检查。`,
				approve: "允许",
				deny: "取消",
				hint: "关闭窗口或按 Esc 即为取消",
			})
		: false;
	if (!approved) throw new Error("用户取消了远程操作");
}
