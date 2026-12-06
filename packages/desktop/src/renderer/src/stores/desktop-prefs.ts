import { DEFAULT_DESKTOP_PREFS, type DesktopPrefs, normalizeDesktopPrefs, type UiState } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { useThemeStore } from "./theme";

/** 桌面端偏好（P11）：持久化在 ui-state.json 的 desktop 字段，main 侧同步应用登录项 / 托盘 / 下载目录。 */
interface DesktopPrefsStore {
	prefs: DesktopPrefs;
	init: (saved?: UiState | null) => Promise<void>;
	update: (patch: Partial<DesktopPrefs>) => void;
}

export const useDesktopPrefsStore = create<DesktopPrefsStore>((set, get) => ({
	prefs: DEFAULT_DESKTOP_PREFS,
	init: async (saved) => {
		const state =
			saved !== undefined
				? saved
				: await getPi()
						.loadUiState()
						.catch(() => null);
		set({ prefs: normalizeDesktopPrefs(state?.desktop) });
	},
	update: (patch) => {
		const prefs = normalizeDesktopPrefs({ ...get().prefs, ...patch });
		set({ prefs });
		getPi()
			.saveUiState({ desktop: prefs })
			.catch((error) => console.error("ui-state 持久化失败", error));
	},
}));

/** 启动期单次读取 ui-state.json 并按字段分发给各 store（取代多处并发 loadUiState IPC）。 */
export async function initUiStateStores(): Promise<void> {
	const saved = await getPi()
		.loadUiState()
		.catch(() => null);
	await Promise.all([useThemeStore.getState().init(saved), useDesktopPrefsStore.getState().init(saved)]);
}
