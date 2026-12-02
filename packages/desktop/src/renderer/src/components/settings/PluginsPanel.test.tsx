// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useCatalogStore } from "../../stores/catalog";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useUiPluginsStore } from "../../stores/ui-plugins";
import { PluginsPanel } from "./PluginsPanel";

const listPluginDirectoryGrants = vi.fn();
const revokePluginDirectoryGrant = vi.fn();

vi.mock("../../api", () => ({
	getPi: () => ({
		listPluginDirectoryGrants,
		revokePluginDirectoryGrant,
		listConfiguredPackages: vi.fn().mockResolvedValue([]),
		getLatestPackageVersions: vi.fn().mockResolvedValue({}),
		getPluginMetadata: vi.fn().mockResolvedValue({}),
		getUiPluginsConfig: vi.fn().mockResolvedValue({ enabled: true, plugins: {}, assignments: {} }),
		listUiPlugins: vi.fn().mockResolvedValue([]),
	}),
}));

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

describe("PluginsPanel", () => {
	it("shows installed plugins, orphaned directory grants with revoke, and navigates to Skills & Connections", async () => {
		vi.stubGlobal("React", React);
		useI18nStore.setState({ language: "zh" });
		listPluginDirectoryGrants.mockResolvedValue([
			{ pluginId: "@example/drone-analysis", kind: "data-files", paths: ["/work/data"] },
			{ pluginId: "@removed/old-plugin", kind: "text-files", paths: ["/work/legacy"] },
		]);
		revokePluginDirectoryGrant.mockResolvedValue({ ok: true });

		useSettingsStore.setState({
			open: true,
			category: "plugins",
			hostPlugins: [
				{
					name: "@example/drone-analysis",
					version: "1.9.2",
					host: "pi",
					status: "available",
					source: "drone",
					packageKind: "pi",
					description: "RNA-seq analysis",
					capabilities: ["analysis"],
					tools: ["analysis_list_adapters"],
					manifestDeclared: true,
					hosts: ["desktop", "pi"],
					lifecycleState: "enabled",
				},
			],
		});
		useCatalogStore.setState({ configuredPackages: [], latestVersions: {}, pluginMetadata: {} });
		useUiPluginsStore.setState({
			config: { enabled: true, plugins: {}, assignments: {} },
			plugins: [],
		});
		useUiStore.setState({ view: "chat" });

		render(<PluginsPanel />);

		expect(screen.getByText("@example/drone-analysis")).toBeTruthy();

		const orphanCard = await screen.findByTestId("orphaned-plugin-grants-card");
		expect(orphanCard.textContent).toContain("@removed/old-plugin");

		const revokeButtons = screen.getAllByRole("button", { name: "撤销" });
		const orphanRevoke = revokeButtons.at(-1);
		expect(orphanRevoke).toBeTruthy();
		if (orphanRevoke) fireEvent.click(orphanRevoke);
		await waitFor(() => {
			expect(revokePluginDirectoryGrant).toHaveBeenCalledWith({
				pluginId: "@removed/old-plugin",
				kind: "text-files",
			});
		});

		fireEvent.click(screen.getByRole("button", { name: "前往技能与连接" }));
		expect(useSettingsStore.getState().open).toBe(false);
		expect(useUiStore.getState().view).toBe("skills");
	});
});
