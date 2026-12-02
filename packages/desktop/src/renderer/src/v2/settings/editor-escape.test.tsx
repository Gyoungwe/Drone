// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { ProviderEditor } from "./ProviderEditor";
import { SettingsSheet } from "./SettingsSheet";

vi.stubGlobal("React", React);

/** 模型提供商页替身：只放一个「编辑」按钮和真实的编辑弹窗 */
function FakeProviders() {
	const [open, setOpen] = useState(false);
	return (
		<>
			<button type="button" onClick={() => setOpen(true)}>
				edit
			</button>
			{open && <ProviderEditor provider={null} onClose={() => setOpen(false)} onSaved={vi.fn()} />}
		</>
	);
}

vi.mock("./ProvidersTab", () => ({ ProvidersTab: () => <FakeProviders /> }));
vi.mock("./AppearanceTab", () => ({ AppearanceTab: () => null }));
vi.mock("./ShortcutsTab", () => ({ ShortcutsTab: () => null }));
vi.mock("./AboutTab", () => ({ AboutTab: () => null }));

afterEach(() => {
	cleanup();
	act(() => useSettingsStore.setState({ open: false }));
});

describe("editor inside the settings sheet", () => {
	it("Escape closes only the top layer (the editor), then the sheet", () => {
		useI18nStore.setState({ language: "zh" });
		render(<SettingsSheet version="0.33.4" />);
		act(() => useSettingsStore.setState({ open: true, category: "models" }));
		fireEvent.click(screen.getByRole("button", { name: "edit" }));
		expect(screen.getByTestId("v2-provider-editor")).toBeTruthy();

		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(screen.queryByTestId("v2-provider-editor")).toBeNull();
		expect(useSettingsStore.getState().open).toBe(true);

		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(useSettingsStore.getState().open).toBe(false);
	});
});
