import { create } from "zustand";
import type { MessageKey } from "../i18n";
import { formatErrorMessage } from "../lib/format";

/** 全局 Toast（顶栏右侧浮动）：非阻塞、自动消失——只用于「需要人知道但不用当场处理」的通知 */

export type ToastSeverity = "error" | "warning" | "info";

export interface AppToast {
	id: string;
	severity: ToastSeverity;
	titleKey: MessageKey;
	/** 扩展信息（原始错误文本，最多一行） */
	detail?: string;
	timestamp: number;
}

interface ToastsState {
	toasts: AppToast[];
	push: (severity: ToastSeverity, titleKey: MessageKey, detail?: string) => void;
	dismiss: (id: string) => void;
}

let nextToastId = 0;

/** 停留时长：读得完再消失——4.5s 起，说明每字约 40ms，上限 12s */
export function toastDurationMs(detail: string | undefined): number {
	return Math.min(12000, Math.max(4500, 2500 + (detail?.length ?? 0) * 40));
}

export const useToastsStore = create<ToastsState>()((set, get) => ({
	toasts: [],
	push: (severity, titleKey, detail) => {
		// 同一条还在显示就不再叠一条（扩展通知会按每个打开的会话各发一次）
		const same = (t: AppToast) => t.severity === severity && t.titleKey === titleKey && t.detail === detail;
		if (get().toasts.some(same)) return;
		const toast: AppToast = {
			id: `toast${nextToastId++}`,
			severity,
			titleKey,
			detail,
			timestamp: Date.now(),
		};
		set((state) => ({ toasts: [...state.toasts.slice(-3), toast] }));
		// 自动消失（4.5s 起，长说明按字数延长、最多 12s；新 toast 挤掉最老的，栈上限 4）
		setTimeout(() => {
			set((state) => ({ toasts: state.toasts.filter((t) => t.id !== toast.id) }));
		}, toastDurationMs(detail));
	},
	dismiss: (id) => set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) })),
}));

/** 便捷入口（store 外调用：主进程回调/持久化 catch 等） */
export const pushToast = (severity: ToastSeverity, titleKey: MessageKey, detail?: string) =>
	useToastsStore.getState().push(severity, titleKey, detail);

/** 统一错误提示入口：提取错误文本并以 error 级别推入 Toast 栈。 */
export function toastError(err: unknown, fallback: MessageKey): void {
	const detail = formatErrorMessage(err);
	pushToast("error", fallback, detail || undefined);
}
