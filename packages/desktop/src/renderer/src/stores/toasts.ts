import { create } from "zustand";
import type { MessageKey } from "../i18n";

/** 全局 Toast（右下角浮动）：非阻塞、自动消失——只用于「需要人知道但不用当场处理」的通知 */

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
	clearInfo: () => void;
}

let nextToastId = 0;

/** 同屏最多保留 2 条提示，避免堆叠遮挡内容 */
export const MAX_VISIBLE_TOASTS = 2;

/** 停留时长：info 级 2.5s 起（上限 3.5s）；error/warning 4.5s 起（按字数延长至最多 12s） */
export function toastDurationMs(detail: string | undefined, severity: ToastSeverity = "warning"): number {
	if (severity === "info") {
		return Math.min(3500, Math.max(2500, 2000 + (detail?.length ?? 0) * 20));
	}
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
		set((state) => ({ toasts: [...state.toasts.slice(-(MAX_VISIBLE_TOASTS - 1)), toast] }));
		// 自动消失：新 toast 挤掉最老的，栈上限 2
		setTimeout(
			() => {
				set((state) => ({ toasts: state.toasts.filter((t) => t.id !== toast.id) }));
			},
			toastDurationMs(detail, severity),
		);
	},
	dismiss: (id) => set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) })),
	clearInfo: () => set((state) => ({ toasts: state.toasts.filter((t) => t.severity !== "info") })),
}));

/** 便捷入口（store 外调用：主进程回调/持久化 catch 等） */
export const pushToast = (severity: ToastSeverity, titleKey: MessageKey, detail?: string) =>
	useToastsStore.getState().push(severity, titleKey, detail);

/** 切页时清理已完成的 info 级提示，保留 error/warning */
export const clearInfoToasts = () => useToastsStore.getState().clearInfo();
