import { hostText } from "@drone/backend";
import { type BrowserWindow, dialog, type WebContents } from "electron";

const NATIVE_EVENT = "native:event:";

/** 插件原生事件询问（`native:event:<name>`）的事件名；别的询问返回 undefined。 */
export function promptedNativeEvent(operation: string | undefined): string | undefined {
	return operation?.startsWith(NATIVE_EVENT) ? operation.slice(NATIVE_EVENT.length) || undefined : undefined;
}

/**
 * 原生事件询问框的文字（T685）：照实写明哪个插件、哪个事件，三个选项各自意味着什么。
 * 按钮顺序：0 拒绝、1 允许（只这一次）、2 本会话允许。
 */
export function nativeEventPrompt(pluginId: string, event: string, approvalDetail?: string) {
	const explanation = hostText(
		`插件 ${pluginId} 的事件「${event}」要做写操作，可能写入知识库，或把会话内容发给模型。\n「允许」只放行这一次。「本会话允许」：本次会话内 ${pluginId} 的「${event}」事件不再询问；只记在内存里，会话结束、切换权限模式、停用或升级插件、重启应用后重新询问，其他事件与其他插件照常询问。「拒绝」只拒绝这一次。`,
		`The plugin ${pluginId} wants to run its "${event}" event, which writes: it may write to the knowledge base or send session content to a model.\n"Allow" permits this time only. "Allow for this session": ${pluginId} is not asked again about "${event}" in this session; this is kept in memory only and asks again after the session ends, the permission mode changes, the plugin is disabled or updated, or the app restarts. Other events and other plugins still ask. "Deny" refuses this time only.`,
	);
	return {
		message: hostText(
			`允许 ${pluginId} 执行事件「${event}」？`,
			`Allow ${pluginId} to run the "${event}" event?`,
		),
		detail: approvalDetail ? `${approvalDetail}\n\n${explanation}` : explanation,
		buttons: [
			hostText("拒绝", "Deny"),
			hostText("允许", "Allow"),
			hostText("本会话允许", "Allow for this session"),
		],
	};
}

/** 问一次原生事件：拒绝 → false，允许 → true，本会话允许 → "session"（窗口已关或已取消一律 false）。 */
export async function askNativeEvent(input: {
	window: BrowserWindow;
	contents: WebContents;
	pluginId: string;
	event: string;
	approvalDetail?: string;
	signal?: AbortSignal;
}): Promise<boolean | "session"> {
	const answer = await dialog.showMessageBox(input.window, {
		type: "question",
		signal: input.signal,
		title: hostText("插件后台权限", "Plugin runtime permission"),
		...nativeEventPrompt(input.pluginId, input.event, input.approvalDetail),
		defaultId: 0,
		cancelId: 0,
	});
	if (answer.response === 0 || input.contents.isDestroyed() || input.signal?.aborted) return false;
	return answer.response === 2 ? "session" : answer.response === 1;
}
