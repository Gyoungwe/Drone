import { useEffect, useState } from "react";
import { create } from "zustand";
import { type AppView, useUiStore } from "../../stores/ui";

export type MobileTab = "inbox" | "chat" | "knowledge" | "hub";
export type MobileHubSection = "projects" | "bots" | "schedule" | "hosts";

export const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

function hasMobileQueryParam(): boolean {
	if (typeof window === "undefined") return false;
	try {
		return new URLSearchParams(window.location.search).get("mobile") === "1";
	} catch {
		return false;
	}
}

function matchesMobileViewport(): boolean {
	if (typeof window === "undefined") return false;
	if (typeof window.matchMedia === "function") {
		return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
	}
	return window.innerWidth > 0 && window.innerWidth < 768;
}

interface MobileNavStore {
	tab: MobileTab | null;
	hubSection: MobileHubSection;
	forcedPreview: boolean;
	drawerOpen: boolean;
	setTab: (tab: MobileTab) => void;
	setHubSection: (section: MobileHubSection) => void;
	setForcedPreview: (forced: boolean) => void;
	setDrawerOpen: (open: boolean) => void;
	toggleDrawer: () => void;
	syncFromUiView: (view: AppView) => void;
}

function viewToMobileState(view: AppView): { tab: MobileTab | null; hubSection?: MobileHubSection } | null {
	if (view === "chat") return { tab: "chat" };
	if (view === "skills" || view === "mobile" || view === "literature") return { tab: null };
	if (view === "knowledge" || view === "memory") return { tab: "knowledge" };
	if (view === "projects" || view === "bots" || view === "schedule" || view === "hosts") {
		return { tab: "hub", hubSection: view };
	}
	return null;
}

export const useMobileNavStore = create<MobileNavStore>((set, get) => ({
	tab: "inbox",
	hubSection: "projects",
	forcedPreview: hasMobileQueryParam(),
	drawerOpen: false,

	setTab: (tab) => {
		set({ tab, drawerOpen: false });
		if (tab === "chat" || tab === "inbox") {
			useUiStore.getState().setView("chat");
		} else if (tab === "knowledge") {
			useUiStore.getState().setView("knowledge");
		} else if (tab === "hub") {
			useUiStore.getState().setView(get().hubSection);
		}
	},

	setHubSection: (hubSection) => {
		set({ tab: "hub", hubSection, drawerOpen: false });
		useUiStore.getState().setView(hubSection);
	},

	setForcedPreview: (forcedPreview) => {
		set({ forcedPreview, drawerOpen: false });
		if (typeof window !== "undefined" && typeof window.history?.replaceState === "function") {
			try {
				const url = new URL(window.location.href);
				if (forcedPreview) url.searchParams.set("mobile", "1");
				else url.searchParams.delete("mobile");
				window.history.replaceState(null, "", url.toString());
			} catch {
				// file:// 或受限环境下忽略 URL 同步
			}
		}
	},

	setDrawerOpen: (drawerOpen) => set({ drawerOpen }),

	toggleDrawer: () => set((state) => ({ drawerOpen: !state.drawerOpen })),

	syncFromUiView: (view) => {
		const mapped = viewToMobileState(view);
		if (!mapped) return;
		set((state) => {
			if (state.tab === "inbox" && view === "chat") return state;
			const nextHub = mapped.hubSection ?? state.hubSection;
			if (state.tab === mapped.tab && state.hubSection === nextHub && !state.drawerOpen) return state;
			return {
				tab: mapped.tab,
				hubSection: nextHub,
				drawerOpen: false,
			};
		});
	},
}));

/** 监听窄屏 `< 768px` 或 `?mobile=1` 强制预览参数，自动在桌面与手机壳层之间切换。 */
export function useIsMobileLayout(): boolean {
	const forcedPreview = useMobileNavStore((s) => s.forcedPreview);
	const [narrow, setNarrow] = useState<boolean>(() => matchesMobileViewport());

	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
		const mql = window.matchMedia(MOBILE_MEDIA_QUERY);
		const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
		setNarrow(mql.matches);
		mql.addEventListener("change", onChange);
		return () => mql.removeEventListener("change", onChange);
	}, []);

	return forcedPreview || narrow;
}
