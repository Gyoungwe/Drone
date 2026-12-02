import { create } from "zustand";

/** V2 确认弹窗请求：取代系统 window.confirm，样式与其他 V2 弹层一致。 */
export interface ConfirmRequest {
	title: string;
	body?: string;
	confirmLabel: string;
	/** 不可撤销的操作：确认按钮用危险色 */
	danger?: boolean;
}

interface PendingConfirm extends ConfirmRequest {
	resolve: (ok: boolean) => void;
}

interface ConfirmStore {
	pending: PendingConfirm | null;
	ask: (request: ConfirmRequest) => Promise<boolean>;
	settle: (ok: boolean) => void;
}

export const useConfirmStore = create<ConfirmStore>((set, get) => ({
	pending: null,
	ask: (request) =>
		new Promise<boolean>((resolve) => {
			// 同一时刻只有一个确认：新请求顶掉旧请求，旧请求按取消处理
			get().pending?.resolve(false);
			set({ pending: { ...request, resolve } });
		}),
	settle: (ok) => {
		const pending = get().pending;
		if (!pending) return;
		set({ pending: null });
		pending.resolve(ok);
	},
}));

/** store 外调用入口：返回用户是否确认。 */
export const askConfirm = (request: ConfirmRequest) => useConfirmStore.getState().ask(request);
