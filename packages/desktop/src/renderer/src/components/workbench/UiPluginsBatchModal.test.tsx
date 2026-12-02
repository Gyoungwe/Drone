// @vitest-environment jsdom

import type { UiPluginInfo } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useUiPluginsStore } from "../../stores/ui-plugins";
import { UiExtensionsBar } from "./PluginSourcesSection";

const plugin = (name: string, enabled: boolean): UiPluginInfo => ({
	name,
	slots: {},
	contributions: [],
	enabled,
	trusted: enabled,
	built: true,
});

function stubStore(plugins: UiPluginInfo[]) {
	const calls: string[] = [];
	const setMaster = vi.fn(async (enabled: boolean) => {
		calls.push(`master:${enabled}`);
	});
	const setPluginEnabled = vi.fn(async (name: string, enabled: boolean) => {
		calls.push(`${name}:${enabled}`);
	});
	useUiPluginsStore.setState({
		config: { enabled: false, plugins: {}, assignments: {} },
		plugins,
		setMaster,
		setPluginEnabled,
	});
	return { calls, setMaster, setPluginEnabled };
}

beforeEach(() => {
	vi.stubGlobal("React", React);
	useI18nStore.setState({ language: "en" });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it("turning the master switch on only opens the picker and cancelling changes nothing", () => {
	const { calls } = stubStore([plugin("alpha", false), plugin("beta", false)]);
	render(<UiExtensionsBar />);
	fireEvent.click(screen.getByRole("switch"));
	const dialog = screen.getByTestId("ui-plugins-batch-dialog");
	fireEvent.keyDown(document, { key: "Escape" });
	expect(screen.queryByTestId("ui-plugins-batch-dialog")).toBeNull();
	expect(dialog).toBeTruthy();
	expect(calls).toEqual([]);
});

it("disables unchecked plugins before the master switch and enables only checked ones", async () => {
	const { calls } = stubStore([plugin("alpha", true), plugin("beta", false), plugin("gamma", false)]);
	render(<UiExtensionsBar />);
	fireEvent.click(screen.getByRole("switch"));
	const dialog = screen.getByTestId("ui-plugins-batch-dialog");
	const boxes = within(dialog).getAllByRole("checkbox");
	fireEvent.click(boxes[0] as HTMLElement);
	fireEvent.click(boxes[1] as HTMLElement);
	fireEvent.click(within(dialog).getByRole("button", { name: "Apply selection (1)" }));
	await waitFor(() => expect(screen.queryByTestId("ui-plugins-batch-dialog")).toBeNull());
	expect(calls).toEqual(["alpha:false", "master:true", "beta:true"]);
});
