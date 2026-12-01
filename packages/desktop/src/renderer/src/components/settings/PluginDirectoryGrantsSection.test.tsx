// @vitest-environment jsdom
import type { PluginDirectoryGrant } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { PluginDirectoryGrantsSection } from "./PluginDirectoryGrantsSection";

const pi = vi.hoisted(() => ({
	listPluginDirectoryGrants: vi.fn(),
	revokePluginDirectoryGrant: vi.fn(),
}));
vi.mock("../../api", () => ({ getPi: () => pi }));
vi.stubGlobal("React", React);
beforeEach(() => {
	vi.clearAllMocks();
	useI18nStore.setState({ language: "en" });
});
afterEach(cleanup);

const grants: PluginDirectoryGrant[] = [
	{ pluginId: "@example/knowledge", kind: "state-write", paths: ["/fixture/state"], grantedAt: "t" },
	{ pluginId: "@example/knowledge", kind: "files-write", paths: ["/fixture/vault"], grantedAt: "t" },
];

it("lists each remembered directory and revokes one category", async () => {
	pi.listPluginDirectoryGrants.mockResolvedValueOnce(grants).mockResolvedValueOnce([grants[0]]);
	pi.revokePluginDirectoryGrant.mockResolvedValue(undefined);
	render(<PluginDirectoryGrantsSection />);
	await screen.findByText("/fixture/vault");
	expect(screen.getByText("State JSON (read, write, delete)")).toBeTruthy();
	fireEvent.click(screen.getAllByText("Revoke")[1] as HTMLElement);
	await waitFor(() => expect(screen.queryByText("/fixture/vault")).toBeNull());
	expect(pi.revokePluginDirectoryGrant).toHaveBeenCalledExactlyOnceWith({
		pluginId: "@example/knowledge",
		kind: "files-write",
	});
});

it("shows nothing when no directory is remembered", async () => {
	pi.listPluginDirectoryGrants.mockResolvedValue([]);
	const { container } = render(<PluginDirectoryGrantsSection />);
	await waitFor(() => expect(pi.listPluginDirectoryGrants).toHaveBeenCalled());
	expect(container.textContent).toBe("");
});
