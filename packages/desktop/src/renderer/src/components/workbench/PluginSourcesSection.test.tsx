// @vitest-environment jsdom

import type { CatalogPackage, HostPluginPackage, PiApi, UiPluginInfo } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useCatalogStore } from "../../stores/catalog";
import { useSettingsStore } from "../../stores/settings";
import { useUiPluginsStore } from "../../stores/ui-plugins";
import { PluginSourcesSection } from "./PluginSourcesSection";

const market = (name: string): CatalogPackage => ({
	name,
	description: `${name} description`,
	author: "author",
	types: ["extension"],
	downloads: 1,
	updatedAt: 1,
	installSource: `npm:${name}`,
});

const host = (name: string, overrides: Partial<HostPluginPackage> = {}): HostPluginPackage => ({
	name,
	version: "1.0.0",
	host: "pi",
	status: "available",
	source: "unknown",
	...overrides,
});

const uiPlugin = (overrides: Partial<UiPluginInfo>): UiPluginInfo => ({
	name: "shipped-ui",
	slots: {},
	contributions: [],
	enabled: true,
	trusted: true,
	built: true,
	...overrides,
});

function installBridge(catalog: CatalogPackage[] = []) {
	const bridge = {
		searchCatalog: vi.fn(async () => ({ packages: catalog, total: catalog.length, page: 1, pageSize: 20 })),
		listConfiguredPackages: vi.fn<PiApi["listConfiguredPackages"]>().mockResolvedValue([]),
		latestPackageVersions: vi.fn<PiApi["latestPackageVersions"]>().mockResolvedValue({}),
		pluginPackageMetadata: vi.fn<PiApi["pluginPackageMetadata"]>().mockResolvedValue({}),
		listPluginDirectoryGrants: vi.fn<PiApi["listPluginDirectoryGrants"]>().mockResolvedValue([]),
		revokePluginDirectoryGrant: vi.fn<PiApi["revokePluginDirectoryGrant"]>().mockResolvedValue(undefined),
	} satisfies Partial<PiApi>;
	vi.stubGlobal("pi", bridge);
	return bridge;
}

beforeEach(() => {
	vi.stubGlobal("React", React);
	useI18nStore.setState({ language: "en" });
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	useCatalogStore.setState(useCatalogStore.getInitialState());
	useSettingsStore.setState({ hostPlugins: [] });
	useUiPluginsStore.setState({ plugins: [] });
});

const packageRows = () =>
	within(screen.getByTestId("plugins-card"))
		.queryAllByRole("listitem")
		.map((row) => row.querySelector("strong, p")?.textContent);

it("shows a clean empty plugin list when nothing is installed or configured", async () => {
	const bridge = installBridge();
	useCatalogStore.setState({ configuredPackages: [] });
	render(<PluginSourcesSection />);
	expect(packageRows()).toEqual([]);
	await waitFor(() => expect(bridge.searchCatalog).toHaveBeenCalled());
	expect(bridge.latestPackageVersions).not.toHaveBeenCalled();
	expect(bridge.pluginPackageMetadata).not.toHaveBeenCalled();
});

it("lists live host packages and configured Drone packages, and hides them from the market", async () => {
	const bridge = installBridge([market("@gyoungwe/sample-plugin"), market("community-extension")]);
	useSettingsStore.setState({
		hostPlugins: [
			host("@gyoungwe/sample-plugin", { description: "Installed sample" }),
			host("@gyoungwe/gone-plugin", { status: "unavailable" }),
		],
	});
	useCatalogStore.setState({
		configuredPackages: [
			{ source: "npm:@gyoungwe/peer-plugin@2.0.0", scope: "user" },
			{ source: "npm:community-extension", scope: "user" },
		],
	});
	render(<PluginSourcesSection />);
	expect(packageRows()).toEqual(["@gyoungwe/peer-plugin", "@gyoungwe/sample-plugin", "community-extension"]);
	expect(screen.getByText("Installed sample")).toBeTruthy();
	await waitFor(() =>
		expect(bridge.pluginPackageMetadata).toHaveBeenCalledWith([
			"@gyoungwe/peer-plugin",
			"@gyoungwe/sample-plugin",
		]),
	);
	expect(bridge.latestPackageVersions).toHaveBeenCalledWith([
		"@gyoungwe/peer-plugin",
		"@gyoungwe/sample-plugin",
		"community-extension",
	]);
	expect(await screen.findByText("community-extension description")).toBeTruthy();
	expect(screen.queryByText("@gyoungwe/sample-plugin description")).toBeNull();
});

it("keeps a package the UI host reports as built in read-only without a version check", async () => {
	const bridge = installBridge();
	useSettingsStore.setState({ hostPlugins: [host("@gyoungwe/shipped-ui", { host: "desktop" })] });
	useCatalogStore.setState({ configuredPackages: [] });
	useUiPluginsStore.setState({ plugins: [uiPlugin({ packageName: "@gyoungwe/shipped-ui", builtin: true })] });
	render(<PluginSourcesSection />);
	const row = screen.getByText("@gyoungwe/shipped-ui", { selector: "strong" }).closest("li");
	if (!row) throw new Error("Package row is missing");
	expect(within(row).getByText("Built in · Enabled")).toBeTruthy();
	await waitFor(() => expect(bridge.pluginPackageMetadata).toHaveBeenCalled());
	expect(bridge.latestPackageVersions).not.toHaveBeenCalled();
});

it("shows each installed plugin's own directory grants in its row and revokes one", async () => {
	const bridge = installBridge();
	const knowledge = "@gyoungwe/pi-knowledge";
	const vault = {
		pluginId: knowledge,
		kind: "files-write" as const,
		paths: ["/fixture/vault"],
		grantedAt: "t",
	};
	const other = {
		pluginId: "@gyoungwe/pi-research",
		kind: "state" as const,
		paths: ["/fixture/other"],
		grantedAt: "t",
	};
	bridge.listPluginDirectoryGrants.mockResolvedValueOnce([vault, other]).mockResolvedValue([other]);
	useCatalogStore.setState({ configuredPackages: [] });
	useSettingsStore.setState({ hostPlugins: [host(knowledge)] });
	render(<PluginSourcesSection />);
	const row = (await screen.findByText("/fixture/vault")).closest("li") as HTMLElement;
	expect(within(row).getByText(knowledge)).toBeTruthy();
	expect(screen.queryByText("/fixture/other")).toBeNull();
	fireEvent.click(within(row).getByText("Revoke"));
	await waitFor(() => expect(screen.queryByText("/fixture/vault")).toBeNull());
	expect(bridge.revokePluginDirectoryGrant).toHaveBeenCalledExactlyOnceWith({
		pluginId: knowledge,
		kind: "files-write",
	});
});
