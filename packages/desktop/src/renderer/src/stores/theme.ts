import type { ThemeMode, UiState } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";

type ResolvedTheme = "light" | "dark";

const media =
	typeof window !== "undefined" && typeof window.matchMedia === "function"
		? window.matchMedia("(prefers-color-scheme: dark)")
		: null;

interface ThemeStore {
	mode: ThemeMode;
	resolved: ResolvedTheme;
	/** 启动时从 ui-state.json 恢复主题（支持传入已读取的 ui-state 避免重复 IPC） */
	init: (saved?: UiState | null) => Promise<void>;
	setMode: (mode: ThemeMode) => void;
}

function applyDom(resolved: ResolvedTheme): void {
	if (typeof document !== "undefined") document.documentElement.dataset.theme = resolved;
}

export const useThemeStore = create<ThemeStore>((set, get) => {
	// system 模式下跟随系统深浅色变化
	media?.addEventListener("change", () => {
		if (get().mode !== "system") return;
		const resolved: ResolvedTheme = media.matches ? "dark" : "light";
		applyDom(resolved);
		set({ resolved });
	});

	const apply = (mode: ThemeMode) => {
		const resolved: ResolvedTheme = mode === "system" ? (media?.matches ? "dark" : "light") : mode;
		applyDom(resolved);
		set({ mode, resolved });
	};

	return {
		mode: "system",
		resolved: media?.matches ? "dark" : "light",

		init: async (saved) => {
			const state =
				saved !== undefined
					? saved
					: await getPi()
							.loadUiState()
							.catch(() => null);
			apply(state?.theme ?? "system");
		},

		setMode: (mode) => {
			apply(mode);
			getPi()
				.saveUiState({ theme: mode })
				.catch((error) => console.error("ui-state 持久化失败", error));
		},
	};
});
