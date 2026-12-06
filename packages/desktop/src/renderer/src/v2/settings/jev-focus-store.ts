import { create } from "zustand";
import { useSettingsStore } from "../../stores/settings";

interface JevSettingsFocusState {
	/** Non-zero when a caller explicitly requested expanding & focusing the Jev section. */
	pendingSeq: number;
	requestExpand: () => void;
	ackExpand: () => void;
}

export const useJevSettingsFocus = create<JevSettingsFocusState>((set) => ({
	pendingSeq: 0,
	requestExpand: () => set((state) => ({ pendingSeq: state.pendingSeq + 1 })),
	ackExpand: () => set({ pendingSeq: 0 }),
}));

/** Opens Settings › Model Providers and requests auto-expanding + scrolling to the Jev section. */
export function openSettingsToJev(): void {
	useJevSettingsFocus.getState().requestExpand();
	useSettingsStore.getState().openWith("models");
}
