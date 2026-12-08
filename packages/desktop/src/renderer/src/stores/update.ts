import type { UpdateState } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";

/** 自动更新状态（main 事件驱动）。null = 尚未收到任何状态（无更新可见性） */
interface UpdateStore {
	state: UpdateState | null;
}

export const useUpdateStore = create<UpdateStore>()(() => ({ state: null }));

let unsubUpdateEvent: (() => void) | null = null;

/** 退订并复位自动更新事件监听（幂等，用于卸载或移动端重配切换 window.pi） */
export function resetUpdateStore(): void {
	const unsub = unsubUpdateEvent;
	unsubUpdateEvent = null;
	unsub?.();
}

/** 订阅 update:event → store（返回幂等退订函数） */
export function initUpdateStore(): () => void {
	if (!unsubUpdateEvent) {
		unsubUpdateEvent = getPi().onUpdateEvent((state) => useUpdateStore.setState({ state }));
	}
	return resetUpdateStore;
}
