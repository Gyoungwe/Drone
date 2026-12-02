// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { getSplashPreference } from "../../splash";
import { useThemeStore } from "../../stores/theme";
import { useToastsStore } from "../../stores/toasts";
import { DEFAULT_SIDEBAR_PREFS, useSidebarPrefs } from "../sidebar-prefs";
import { AppearanceTab } from "./AppearanceTab";
import { DEFAULT_V2_PREFS, useV2Prefs } from "./v2-prefs";

vi.hoisted(() => {
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: () => ({
			matches: false,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
});
vi.stubGlobal("React", React);

const setMode = vi.fn(async () => undefined);

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useThemeStore.setState({ mode: "light", setMode });
	useV2Prefs.setState(DEFAULT_V2_PREFS);
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	setMode.mockClear();
	useToastsStore.setState({ toasts: [] });
});

describe("V2 AppearanceTab", () => {
	it("switches theme through the theme store and confirms with a toast", () => {
		render(<AppearanceTab />);
		fireEvent.click(screen.getByRole("button", { name: /午夜石板/ }));
		expect(setMode).toHaveBeenCalledWith("dark");
		expect(useToastsStore.getState().toasts.at(-1)?.detail).toBe("午夜石板");
	});

	it("persists the splash rhythm, including turning it off", () => {
		render(<AppearanceTab />);
		fireEvent.click(screen.getByRole("button", { name: "极速 1.5s" }));
		expect(getSplashPreference()).toBe("fast");
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		expect(getSplashPreference()).toBe("off");
		expect(screen.getByRole("button", { name: "关闭" }).getAttribute("aria-pressed")).toBe("true");
	});

	it("toggles the home horizon and changes the reading size in the V2 prefs", () => {
		render(<AppearanceTab />);
		fireEvent.click(screen.getByRole("switch", { name: "首页输入框下方显示草坡地平线" }));
		expect(useV2Prefs.getState().homeHorizon).toBe(false);
		fireEvent.change(screen.getByRole("combobox", { name: "工作台正文字号" }), { target: { value: "16" } });
		expect(useV2Prefs.getState().readerFontSize).toBe(16);
		expect(JSON.parse(localStorage.getItem("drone.v2.prefs") ?? "{}")).toEqual({
			homeHorizon: false,
			readerFontSize: 16,
		});
	});

	it("edits the sidebar nickname here (moved out of the old account menu), saving on Enter", () => {
		useSidebarPrefs.setState(DEFAULT_SIDEBAR_PREFS);
		render(<AppearanceTab />);
		const input = screen.getByRole("textbox", { name: "称呼" });
		fireEvent.change(input, { target: { value: "  洋伟 " } });
		fireEvent.keyDown(input, { key: "Enter" });
		fireEvent.blur(input);
		expect(useSidebarPrefs.getState().nickname).toBe("洋伟");
	});
});
