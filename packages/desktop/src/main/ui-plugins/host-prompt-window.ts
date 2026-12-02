import { randomUUID } from "node:crypto";
import { BrowserWindow, nativeTheme } from "electron";
import {
	HOST_PROMPT_WIDTH,
	type HostPromptRequest,
	hostPromptHeight,
	hostPromptPage,
} from "./host-prompt-page";

/**
 * 宿主独立授权窗：一扇只属于主进程的小窗口（无 preload、关闭 JavaScript、沙箱），
 * 用产品弹窗样式显示授权内容。决定只来自这扇窗自己的导航：按钮是带一次性 nonce 的链接，
 * 主进程拦截导航后取消跳转并据此作答。关闭窗口、按 Esc、调用方取消一律视为拒绝。
 * 页面（含插件代码）无法向这扇窗发送任何东西，安全性与系统对话框相同。
 */
export function openHostPrompt(
	parent: BrowserWindow,
	request: HostPromptRequest,
	signal?: AbortSignal,
): Promise<boolean> {
	if (signal?.aborted || parent.isDestroyed()) return Promise.resolve(false);
	const nonce = randomUUID();
	const prompt = new BrowserWindow({
		parent,
		modal: true,
		show: false,
		width: HOST_PROMPT_WIDTH,
		height: hostPromptHeight(request),
		frame: false,
		transparent: true,
		resizable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		title: request.kind,
		webPreferences: {
			javascript: false,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			devTools: false,
			spellcheck: false,
		},
	});
	return new Promise<boolean>((resolve) => {
		let settled = false;
		let decision = false;
		const finish = () => resolve(decision);
		const onAbort = () => settle(false);
		const settle = (approved: boolean) => {
			if (settled) return;
			settled = true;
			decision = approved && !signal?.aborted && !parent.isDestroyed();
			signal?.removeEventListener("abort", onAbort);
			if (prompt.isDestroyed()) {
				finish();
				return;
			}
			// Wait for the modal sheet to finish closing before resolving so queued macOS sheets never overlap.
			prompt.once("closed", finish);
			prompt.close();
		};
		const contents = prompt.webContents;
		contents.on("will-navigate", (event, url) => {
			event.preventDefault();
			settle(url === `drone-host-prompt://${nonce}/allow`);
		});
		contents.on("will-redirect", (event) => {
			event.preventDefault();
			settle(false);
		});
		contents.on("did-fail-load", () => settle(false));
		contents.on("render-process-gone", () => settle(false));
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		contents.on("before-input-event", (_event, input) => {
			if (input.type === "keyDown" && input.key === "Escape") settle(false);
		});
		prompt.on("closed", () => settle(false));
		signal?.addEventListener("abort", onAbort, { once: true });
		prompt.once("ready-to-show", () => {
			if (!settled && !prompt.isDestroyed()) prompt.show();
		});
		const html = hostPromptPage(request, nonce, nativeTheme.shouldUseDarkColors);
		// 页面加载失败同样按拒绝收口（失败关闭）
		void prompt
			.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
			.catch(() => settle(false));
	});
}
