// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useMobileNavStore } from "../mobile/use-mobile-layout";
import { MobileLinkTab } from "./MobileLinkTab";
import {
	DEFAULT_MOBILE_LINK_PREFS,
	MOBILE_LINK_STORAGE_KEY,
	parseMobileLinkPrefs,
	useMobileLinkPrefs,
} from "./mobile-link-prefs";

vi.stubGlobal("React", React);

beforeEach(() => {
	localStorage.clear();
	useI18nStore.setState({ language: "zh" });
	useMobileLinkPrefs.setState(DEFAULT_MOBILE_LINK_PREFS);
	useMobileNavStore.setState({ forcedPreview: false, tab: "inbox" });
	useSettingsStore.setState({ open: true, category: "appearance" });
});

afterEach(() => {
	cleanup();
});

describe("mobile-link-prefs", () => {
	it("validates stored fields and falls back on malformed JSON", () => {
		expect(parseMobileLinkPrefs(null)).toEqual(DEFAULT_MOBILE_LINK_PREFS);
		expect(parseMobileLinkPrefs("{broken")).toEqual(DEFAULT_MOBILE_LINK_PREFS);
		expect(
			parseMobileLinkPrefs(
				JSON.stringify({
					enabled: true,
					accessMode: "readonly",
					channels: { lan: false, tailscale: true, cloudflareTunnel: true },
				}),
			),
		).toEqual({
			enabled: true,
			accessMode: "readonly",
			channels: { lan: false, tailscale: true, cloudflareTunnel: true },
		});
		expect(
			parseMobileLinkPrefs(JSON.stringify({ enabled: "yes", accessMode: "admin", channels: "bad" })),
		).toEqual(DEFAULT_MOBILE_LINK_PREFS);
	});
});

describe("MobileLinkTab", () => {
	it("persists toggles and access mode changes to localStorage", () => {
		render(<MobileLinkTab />);

		expect(screen.getByTestId("v2-settings-mobile")).toBeTruthy();
		expect(screen.getByTestId("v2-mlink-desktop-only").textContent).toContain("API / OAuth");
		expect(screen.getByTestId("v2-mlink-devices-empty")).toBeTruthy();

		const enableSwitch = screen.getByRole("switch", { name: "启用手机端网页互联" });
		fireEvent.click(enableSwitch);
		expect(useMobileLinkPrefs.getState().enabled).toBe(true);

		fireEvent.click(screen.getByRole("button", { name: "仅观察只读" }));
		expect(useMobileLinkPrefs.getState().accessMode).toBe("readonly");

		const stored = parseMobileLinkPrefs(localStorage.getItem(MOBILE_LINK_STORAGE_KEY));
		expect(stored.enabled).toBe(true);
		expect(stored.accessMode).toBe("readonly");
	});

	it("regenerates one-time pairing code and toggles mobile preview", () => {
		render(<MobileLinkTab />);

		const otpNode = screen.getByTestId("v2-mlink-otp-code");
		expect(otpNode.textContent).toMatch(/^DRN-\d{3}-\d{3}$/);

		fireEvent.click(screen.getByTestId("v2-mlink-refresh-otp"));
		expect(screen.getByTestId("v2-mlink-otp-code").textContent).toMatch(/^DRN-\d{3}-\d{3}$/);

		fireEvent.click(screen.getByTestId("v2-mlink-preview-mobile"));
		expect(useMobileNavStore.getState().forcedPreview).toBe(true);
		expect(useSettingsStore.getState().open).toBe(false);
	});
});
