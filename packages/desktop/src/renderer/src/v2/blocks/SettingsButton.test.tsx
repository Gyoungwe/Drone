// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { SettingsButton } from "./SettingsButton";

vi.stubGlobal("React", React);

afterEach(cleanup);

describe("V2 SettingsButton", () => {
	it("opens the full settings page directly", () => {
		useI18nStore.setState({ language: "zh" });
		const openWith = vi.fn();
		useSettingsStore.setState({ openWith, open: false });
		render(<SettingsButton />);
		fireEvent.click(screen.getByRole("button", { name: "设置" }));
		expect(openWith).toHaveBeenCalledWith("appearance");
	});
});
