import type { UpdateState } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { translate, useI18nStore } from "../i18n";
import { pushToast } from "./toasts";

/** 自动更新状态（main 事件驱动）。null = 尚未收到任何状态（无更新可见性） */
interface UpdateStore {
	state: UpdateState | null;
}

export const useUpdateStore = create<UpdateStore>()(() => ({ state: null }));

const runtime: {
	unsubUpdateEvent: (() => void) | null;
	notifiedCoreVersions: Set<string>;
} = {
	unsubUpdateEvent: null,
	notifiedCoreVersions: new Set(),
};

function maybeNotifyCoreUpdateReady(state: UpdateState): void {
	if (state.phase !== "downloaded" || state.kind !== "core") return;
	if (runtime.notifiedCoreVersions.has(state.version)) return;
	runtime.notifiedCoreVersions.add(state.version);
	const lang = useI18nStore.getState().language;
	const detailKey = state.autoRestartPending
		? "toast.coreUpdateReadyDetailAuto"
		: "toast.coreUpdateReadyDetailManual";
	pushToast("info", "toast.coreUpdateReady", translate(lang, detailKey, { version: state.version }));
}

/** 退订并复位自动更新事件监听（幂等，用于卸载或移动端重配切换 window.pi） */
export function resetUpdateStore(): void {
	const unsub = runtime.unsubUpdateEvent;
	runtime.unsubUpdateEvent = null;
	runtime.notifiedCoreVersions.clear();
	unsub?.();
}

/** 订阅 update:event → store（返回幂等退订函数） */
export function initUpdateStore(): () => void {
	if (!runtime.unsubUpdateEvent) {
		runtime.unsubUpdateEvent = getPi().onUpdateEvent((state) => {
			useUpdateStore.setState({ state });
			maybeNotifyCoreUpdateReady(state);
		});
	}
	return resetUpdateStore;
}
