import { BrowserWindow } from "electron";
import { isHelperWindow } from "../window";

/** 模块私有品牌符号（严禁使用 Symbol.for 违反 R4）。 */
const MOBILE_CALLER_BRAND = Symbol("mobileGatewayCaller");

export interface MobileCallerEvent {
	readonly [MOBILE_CALLER_BRAND]: true;
	readonly sender: { readonly id: number };
	readonly senderFrame: null;
}

/** 为已通过 Mobile Gateway 令牌鉴权与策略校验的调用构造受信任调用上下文。 */
export function createMobileCallerEvent(slotId: number): MobileCallerEvent {
	return {
		[MOBILE_CALLER_BRAND]: true,
		sender: { id: -1000 - Math.max(0, Math.floor(slotId)) },
		senderFrame: null,
	};
}

export function isMobileCallerEvent(event: unknown): event is MobileCallerEvent {
	if (typeof event !== "object" || event === null) return false;
	return Reflect.get(event, MOBILE_CALLER_BRAND) === true;
}

/**
 * 统一主调方守卫：
 * - 已认证移动端请求（经网关 beforeInvoke 硬隔离后注入私有品牌）放行；
 * - 桌面 IPC 严格校验调用来自应用主窗口主框架，拒绝内嵌预览 iframe。
 */
export function assertMainFrame(event: unknown, scope: string, method?: string): void {
	if (isMobileCallerEvent(event)) return;
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	const win = invokeEvent?.sender ? BrowserWindow.fromWebContents(invokeEvent.sender) : null;
	if (
		!invokeEvent?.sender ||
		!win ||
		isHelperWindow(win) ||
		!invokeEvent.senderFrame ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	) {
		const target = method ? `${scope} ${method}` : scope;
		throw new Error(`${target} requires main frame (main renderer frame)`);
	}
}
