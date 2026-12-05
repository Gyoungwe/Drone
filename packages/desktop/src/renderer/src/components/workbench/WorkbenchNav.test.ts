// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import {
	readInitialSidebarCollapsed,
	SIDEBAR_COLLAPSE_KEY,
	SIDEBAR_WIDE_BREAKPOINT,
	writeSidebarCollapsed,
} from "../../v2/sidebar-prefs";
import { isPrimaryNavActive, WORKBENCH_NAV_ORDER, WorkbenchNav } from "./WorkbenchNav";

vi.stubGlobal("React", React);

afterEach(() => {
	cleanup();
	localStorage.clear();
	useUiStore.setState({ view: "chat" });
	useSettingsStore.setState({ open: false });
});

describe("pluginized workbench navigation", () => {
	it("keeps the primary entries (Projects -> Literature -> Bots) ahead of the project tree", () => {
		expect(WORKBENCH_NAV_ORDER).toEqual([
			"newTask",
			"projects",
			"literature",
			"bots",
			"knowledge",
			"skills",
			"hosts",
		]);
	});
});

describe("literature nav entry", () => {
	it("highlights Literature only on the literature view", () => {
		const base = { settingsOpen: false, settingsCategory: "models" } as const;
		expect(isPrimaryNavActive("literature", { ...base, view: "literature" })).toBe(true);
		expect(isPrimaryNavActive("literature", { ...base, view: "literature", settingsOpen: true })).toBe(false);
		expect(isPrimaryNavActive("literature", { ...base, view: "projects" })).toBe(false);
		expect(isPrimaryNavActive("projects", { ...base, view: "literature" })).toBe(false);
	});
});

describe("workbench nav active states", () => {
	it("highlights Projects only on the project space page", () => {
		const base = { settingsOpen: false, settingsCategory: "models" } as const;
		expect(isPrimaryNavActive("projects", { ...base, view: "projects" })).toBe(true);
		expect(isPrimaryNavActive("projects", { ...base, view: "chat" })).toBe(false);
		expect(isPrimaryNavActive("newTask", { ...base, view: "projects" })).toBe(false);
		expect(isPrimaryNavActive("hosts", { ...base, view: "projects" })).toBe(false);
	});

	it("highlights Bots only on the Bots page", () => {
		expect(
			isPrimaryNavActive("bots", { view: "bots", settingsOpen: false, settingsCategory: "models" }),
		).toBe(true);
		expect(isPrimaryNavActive("bots", { view: "bots", settingsOpen: true, settingsCategory: "models" })).toBe(
			false,
		);
		expect(
			isPrimaryNavActive("newTask", { view: "bots", settingsOpen: false, settingsCategory: "models" }),
		).toBe(false);
	});

	it("keeps the four primary entries aligned with their real destination", () => {
		expect(
			isPrimaryNavActive("newTask", { view: "chat", settingsOpen: false, settingsCategory: "models" }),
		).toBe(true);
		expect(
			isPrimaryNavActive("knowledge", { view: "knowledge", settingsOpen: false, settingsCategory: "models" }),
		).toBe(true);
		expect(isPrimaryNavActive("skills", { view: "chat", settingsOpen: true, settingsCategory: "mcp" })).toBe(
			true,
		);
		expect(
			isPrimaryNavActive("hosts", { view: "chat", settingsOpen: true, settingsCategory: "compute" }),
		).toBe(true);
	});

	it("does not leave New task highlighted while a settings destination is open", () => {
		expect(
			isPrimaryNavActive("newTask", { view: "chat", settingsOpen: true, settingsCategory: "skills" }),
		).toBe(false);
		expect(
			isPrimaryNavActive("hosts", { view: "chat", settingsOpen: false, settingsCategory: "compute" }),
		).toBe(false);
	});

	it("ignores legacy drone.sidebar.collapsed=1 and expands by default on wide viewports", () => {
		localStorage.setItem("drone.sidebar.collapsed", "1");
		expect(readInitialSidebarCollapsed(SIDEBAR_WIDE_BREAKPOINT)).toBe(false);
		expect(readInitialSidebarCollapsed(1440)).toBe(false);
		expect(readInitialSidebarCollapsed(960)).toBe(true);
	});

	it("respects explicit V2 sidebar collapse preference", () => {
		writeSidebarCollapsed(true);
		expect(localStorage.getItem(SIDEBAR_COLLAPSE_KEY)).toBe("1");
		expect(readInitialSidebarCollapsed(1440)).toBe(true);
		writeSidebarCollapsed(false);
		expect(localStorage.getItem(SIDEBAR_COLLAPSE_KEY)).toBe("0");
		expect(readInitialSidebarCollapsed(960)).toBe(false);
	});
});

describe("WorkbenchNav Mobile Link entry", () => {
	it("renders Mobile Link immediately below Schedule and switches to mobile view on click", () => {
		useI18nStore.setState({ language: "zh" });
		render(React.createElement(WorkbenchNav, { sessions: null, account: null }));
		const nav = screen.getByRole("navigation");
		const buttons = Array.from(nav.querySelectorAll("button"));
		const labels = buttons.map((btn) => btn.textContent?.trim());
		const scheduleIdx = labels.indexOf("日程");
		const mobileIdx = labels.indexOf("手机互联");
		expect(scheduleIdx).toBeGreaterThan(-1);
		expect(mobileIdx).toBe(scheduleIdx + 1);

		const mobileBtn = screen.getByTestId("workbench-nav-mobile");
		fireEvent.click(mobileBtn);
		expect(useUiStore.getState().view).toBe("mobile");
		expect(mobileBtn.getAttribute("aria-current")).toBe("page");
	});
});
