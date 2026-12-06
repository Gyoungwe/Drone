// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { type SettingsCategory, useSettingsStore } from "../../stores/settings";
import { SettingsSheet } from "./SettingsSheet";

vi.stubGlobal("React", React);
vi.mock("./AppearanceTab", () => ({ AppearanceTab: () => <div data-testid="tab-appearance" /> }));
vi.mock("./ProvidersTab", () => ({ ProvidersTab: () => <div data-testid="tab-providers" /> }));
vi.mock("./AboutTab", () => ({ AboutTab: () => <div data-testid="tab-about" /> }));

/** 只设开合与分类（openWith 还会经 IPC 刷新数据，界面测试不需要） */
const open = (category: SettingsCategory) => act(() => useSettingsStore.setState({ open: true, category }));

beforeEach(() => useI18nStore.setState({ language: "zh" }));
afterEach(() => {
	cleanup();
	act(() => useSettingsStore.getState().setOpen(false));
});

describe("V2 SettingsSheet", () => {
	it("renders nothing while settings are closed", () => {
		render(<SettingsSheet version="0.33.4" />);
		expect(screen.queryByTestId("v2-settings")).toBeNull();
	});

	it("shows the three design categories and the version in the rail", () => {
		render(<SettingsSheet version="0.33.4" />);
		open("appearance");
		expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["外观", "模型提供商", "关于"]);
		expect(screen.getByTestId("tab-appearance")).toBeTruthy();
		expect(screen.getByTestId("v2-settings").textContent).toContain("v0.33.4");
	});

	it("lets the category rail be resized from its right-edge separator", () => {
		localStorage.removeItem("drone.v2.rail.settings.v2");
		render(<SettingsSheet version="0.37.0" />);
		open("appearance");
		const resizer = screen.getByTestId("v2-settings-rail-resizer");
		expect(resizer.getAttribute("aria-valuenow")).toBe("136");
		fireEvent.keyDown(resizer, { key: "ArrowRight" });
		expect(localStorage.getItem("drone.v2.rail.settings.v2")).toBe("152");
		fireEvent.doubleClick(resizer);
		expect(resizer.getAttribute("aria-valuenow")).toBe("136");
	});

	it("lands legacy openWith categories on the matching tab", () => {
		render(<SettingsSheet version="0.33.4" />);
		open("models");
		expect(screen.getByTestId("tab-providers")).toBeTruthy();
		act(() => useSettingsStore.getState().setOpen(false));
		open("general");
		expect(screen.getByTestId("tab-appearance")).toBeTruthy();
	});

	it("explains where moved categories went instead of silently showing another page", () => {
		render(<SettingsSheet version="0.33.4" />);
		open("permissions");
		expect(screen.getByRole("status").textContent).toContain("技能与连接");
		fireEvent.click(screen.getByRole("tab", { name: "关于" }));
		expect(screen.getByTestId("tab-about")).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("closes on Escape, the persistent pill close button and the scrim", () => {
		render(<SettingsSheet version="0.33.4" />);
		open("about");
		const closeBtn = screen.getByTestId("v2-settings-close");
		expect(closeBtn.getAttribute("aria-label")).toBe("关闭");
		expect(closeBtn.textContent).toContain("关闭");
		expect(closeBtn.textContent).toContain("ESC");
		// 关闭按钮挂载在 .v2-set-sheet 上，不在滚动层 .v2-set-main 内部
		expect(closeBtn.closest(".v2-set-main")).toBeNull();
		expect(closeBtn.closest(".v2-set-sheet")).not.toBeNull();

		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(useSettingsStore.getState().open).toBe(false);

		open("about");
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		expect(useSettingsStore.getState().open).toBe(false);

		open("about");
		const dialog = screen.getByTestId("v2-settings");
		expect(dialog.tagName).toBe("DIALOG");
		expect(dialog.getAttribute("closedby")).toBe("any");
		fireEvent(dialog, new Event("close"));
		expect(useSettingsStore.getState().open).toBe(false);
	});
});
