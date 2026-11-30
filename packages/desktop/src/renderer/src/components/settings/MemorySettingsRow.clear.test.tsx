// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { MemorySettingsRow } from "./MemorySettingsRow";

vi.stubGlobal("React", React);

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

it("sends clearing to the memory page instead of clearing without a confirmation", async () => {
	const memoryClear = vi.fn(async () => ({ enabled: true, count: 0, lastLoaded: 0 }));
	const status = { enabled: true, count: 4, lastLoaded: 0 };
	vi.stubGlobal("pi", { memoryGetStatus: vi.fn(async () => status), memoryClear });
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/work/rice-drought" });
	useSettingsStore.setState({ open: true });
	useUiStore.setState({ view: "chat" });
	render(<MemorySettingsRow />);
	const button = await screen.findByRole("button", { name: "去记忆页清空" });
	await vi.waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
	fireEvent.click(button);
	expect(memoryClear).not.toHaveBeenCalled();
	expect(useUiStore.getState().view).toBe("memory");
	expect(useSettingsStore.getState().open).toBe(false);
});
