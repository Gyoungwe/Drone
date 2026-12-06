import { create } from "zustand";

/** T857 退役占位：待与 T856（清除 MessageList.tsx 中 centerOrbEnabled）合流后整删。 */
interface UiPreferencesStore {
	centerOrbEnabled: boolean;
}

export const useUiPreferencesStore = create<UiPreferencesStore>(() => ({
	centerOrbEnabled: false,
}));
