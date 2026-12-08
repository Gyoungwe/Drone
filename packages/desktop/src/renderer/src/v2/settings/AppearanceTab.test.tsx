// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { getSplashPreference } from "../../splash";
import { useThemeStore } from "../../stores/theme";
import { useToastsStore } from "../../stores/toasts";
import { AppearanceTab } from "./AppearanceTab";
import { DEFAULT_V2_PREFS, useV2Prefs } from "./v2-prefs";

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

	it("toggles the home horizon and omits the legacy reading-size combobox", () => {
		render(<AppearanceTab />);
		expect(screen.queryByRole("combobox")).toBeNull();
		fireEvent.click(screen.getByRole("switch", { name: "首页输入框下方显示草坡地平线" }));
		expect(useV2Prefs.getState().homeHorizon).toBe(false);
		expect(JSON.parse(localStorage.getItem("drone.v2.prefs") ?? "{}")).toEqual({
			homeHorizon: false,
			uiFontScale: "md",
			codeFontScale: "md",
		});
	});

	it("updates independent UI/body and code font scales via four-step Segmented controls", () => {
		render(<AppearanceTab />);
		const uiGroup = screen.getByRole("group", { name: "界面与正文字号" });
		const codeGroup = screen.getByRole("group", { name: "代码字号" });
		fireEvent.click(uiGroup.querySelector('button[aria-pressed="false"]:last-of-type') as HTMLElement);
		fireEvent.click(codeGroup.querySelector('button[aria-pressed="false"]:first-of-type') as HTMLElement);
		expect(useV2Prefs.getState().uiFontScale).toBe("xl");
		expect(useV2Prefs.getState().codeFontScale).toBe("sm");
		expect(JSON.parse(localStorage.getItem("drone.v2.prefs") ?? "{}")).toEqual({
			homeHorizon: true,
			uiFontScale: "xl",
			codeFontScale: "sm",
		});
	});
});
