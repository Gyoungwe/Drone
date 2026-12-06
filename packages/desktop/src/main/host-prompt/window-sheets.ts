import { AppContract, channelOf } from "@drone/shared";
import type { BrowserWindow } from "electron";
import { broadcastToMobileGateway } from "../mobile-gateway/bootstrap";
import type { HostPromptRequest } from "./host-prompt-page";
import { openHostPrompt } from "./host-prompt-window";

const HOST_PROMPT_CHANNEL = channelOf(AppContract, "hostPromptEvent");

function emitHostPromptEvent(window: BrowserWindow, payload: { open: boolean; title: string }): void {
	if (!isWindowDestroyed(window)) {
		window.webContents?.send(HOST_PROMPT_CHANNEL, payload);
	}
	broadcastToMobileGateway(HOST_PROMPT_CHANNEL, payload);
}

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

/** 宿主独立授权窗（产品弹窗样式），与本窗口上的其它宿主对话框排队；取消或窗口已关闭即拒绝。 */
export function showHostPromptSheet(
	window: BrowserWindow,
	request: HostPromptRequest,
	signal?: AbortSignal,
): Promise<boolean> {
	return oneSheetAt(
		window,
		async () => {
			emitHostPromptEvent(window, { open: true, title: request.title });
			try {
				return await openHostPrompt(window, request, signal);
			} finally {
				emitHostPromptEvent(window, { open: false, title: "" });
			}
		},
		() => false,
		signal,
	);
}
