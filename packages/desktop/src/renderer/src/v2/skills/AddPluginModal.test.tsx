// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { AddPluginModal } from "./AddPluginModal";

vi.stubGlobal("React", React);

const pi = {
	latestPackageVersions: vi.fn(
		async (names: string[]): Promise<Record<string, string | null>> =>
			Object.fromEntries(names.map((n) => [n, "2.3.0"])),
	),
	installPackage: vi.fn(),
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.stubGlobal("pi", pi);
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

it("reads an npm package's version and states it runs in-process before offering install", async () => {
	render(<AddPluginModal onClose={() => undefined} onDone={() => undefined} />);
	const modal = within(await screen.findByTestId("v2-plugin-modal"));
	fireEvent.change(modal.getByLabelText(/npm 包名/), { target: { value: "npm:pi-lab-notes" } });
	expect(modal.queryByRole("button", { name: "安装插件" })).toBeNull();
	fireEvent.click(modal.getByRole("button", { name: "读取并核对" }));
	const preview = within(await modal.findByTestId("v2-plugin-preview"));
	expect(preview.getByText("pi-lab-notes · 2.3.0")).toBeTruthy();
	expect(preview.getByText("npm:pi-lab-notes@2.3.0")).toBeTruthy();
	expect(modal.getByText(/同一进程里运行/)).toBeTruthy();
	expect(modal.getByRole("button", { name: "安装插件" })).toBeTruthy();
	expect(pi.latestPackageVersions).toHaveBeenCalledWith(["pi-lab-notes"]);
	expect(pi.installPackage).not.toHaveBeenCalled();
});

it("installs exactly the version the preview showed", async () => {
	render(<AddPluginModal onClose={() => undefined} onDone={() => undefined} />);
	const modal = within(await screen.findByTestId("v2-plugin-modal"));
	fireEvent.change(modal.getByLabelText(/npm 包名/), { target: { value: "pi-lab-notes" } });
	fireEvent.click(modal.getByRole("button", { name: "读取并核对" }));
	await modal.findByTestId("v2-plugin-preview");
	fireEvent.click(modal.getByRole("button", { name: "安装插件" }));
	await vi.waitFor(() => expect(pi.installPackage).toHaveBeenCalledWith("pi-lab-notes", "2.3.0"));
});

it("refuses to offer install when npm has no such package", async () => {
	pi.latestPackageVersions.mockResolvedValueOnce({ "pi-missing": null });
	render(<AddPluginModal onClose={() => undefined} onDone={() => undefined} />);
	const modal = within(await screen.findByTestId("v2-plugin-modal"));
	fireEvent.change(modal.getByLabelText(/npm 包名/), { target: { value: "pi-missing" } });
	fireEvent.click(modal.getByRole("button", { name: "读取并核对" }));
	expect(await modal.findByText(/pi-missing not found/)).toBeTruthy();
	expect(modal.queryByRole("button", { name: "安装插件" })).toBeNull();
});
