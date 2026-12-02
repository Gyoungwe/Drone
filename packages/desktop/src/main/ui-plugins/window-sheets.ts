import {
	type BrowserWindow,
	dialog,
	type MessageBoxOptions,
	type MessageBoxReturnValue,
	type OpenDialogOptions,
	type OpenDialogReturnValue,
} from "electron";
import type { HostPromptRequest } from "./host-prompt-page";
import { openHostPrompt } from "./host-prompt-window";

/**
 * On macOS a host dialog with a parent window is a sheet on that window. A second alert waits
 * behind an attached sheet, but an open panel begun while another sheet is attached never
 * appears and only completes when the window closes (T707: a plugin's directory grant asked
 * while a policy confirmation was showing left session creation waiting forever). The host's
 * plugin sheets on one window are therefore shown one after another.
 */
const queues = new WeakMap<BrowserWindow, Promise<unknown>>();

function isWindowDestroyed(window: BrowserWindow): boolean {
	return typeof window.isDestroyed === "function" && window.isDestroyed();
}

function runShow<T>(show: () => Promise<T>): Promise<T> {
	try {
		return show();
	} catch (error) {
		return Promise.reject(error);
	}
}

function raceAbort<T>(pending: Promise<T>, signal: AbortSignal | undefined, canceled: () => T): Promise<T> {
	if (!signal) return pending;
	if (signal.aborted) return Promise.resolve(canceled());
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => resolve(canceled());
		signal.addEventListener("abort", onAbort, { once: true });
		pending.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** Shows at once when the window has no host sheet, otherwise after the last one closes. */
function oneSheetAt<T>(
	window: BrowserWindow,
	show: () => Promise<T>,
	canceled: () => T,
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted || isWindowDestroyed(window)) return Promise.resolve(canceled());
	const previous = queues.get(window);
	const run = () =>
		signal?.aborted || isWindowDestroyed(window)
			? Promise.resolve(canceled())
			: runShow(show).then((value) => (isWindowDestroyed(window) ? canceled() : value));
	const result = previous ? previous.then(run) : run();
	const closed = result.catch(() => undefined);
	queues.set(window, closed);
	void closed.then(() => {
		if (queues.get(window) === closed) queues.delete(window);
	});
	return raceAbort(result, signal, canceled);
}

/** A message box sheet; one aborted or whose window closed fails closed without showing. */
export function showMessageBoxSheet(
	window: BrowserWindow,
	options: MessageBoxOptions,
): Promise<MessageBoxReturnValue> {
	return oneSheetAt(
		window,
		() => dialog.showMessageBox(window, options),
		() => ({ response: options.cancelId ?? -1, checkboxChecked: false }),
		options.signal,
	);
}

/** An open panel sheet, shown once every earlier host sheet on the window has closed. */
export function showOpenDialogSheet(
	window: BrowserWindow,
	options: OpenDialogOptions & { signal?: AbortSignal },
): Promise<OpenDialogReturnValue> {
	const { signal, ...dialogOptions } = options;
	return oneSheetAt(
		window,
		() => dialog.showOpenDialog(window, dialogOptions),
		() => ({ canceled: true, filePaths: [] }),
		signal,
	);
}

/** 宿主独立授权窗（产品弹窗样式），与本窗口上的其它宿主对话框排队；取消或窗口已关闭即拒绝。 */
export function showHostPromptSheet(
	window: BrowserWindow,
	request: HostPromptRequest,
	signal?: AbortSignal,
): Promise<boolean> {
	return oneSheetAt(
		window,
		() => openHostPrompt(window, request, signal),
		() => false,
		signal,
	);
}
