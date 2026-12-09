// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import type { RowEnv } from "./CapabilityRowActions";
import type { CapItem } from "./capability-items";
import { NpmUpdateButtons } from "./NpmUpdateButtons";

const checkThirdPartyNpmUpdates = vi.fn();
const updateThirdPartyNpmPackage = vi.fn();

vi.mock("../../api", () => ({
	getPi: () => ({
		checkThirdPartyNpmUpdates,
		updateThirdPartyNpmPackage,
	}),
}));

const BASE_ITEM: CapItem = {
	id: "plugin:user:npm:community-ext",
	category: "plugin",
	name: "community-ext",
	type: "插件 · user",
	description: "npm:community-ext",
	assign: { kind: "extension", name: "community-ext" },
	npmUpdate: {
		source: "npm:community-ext",
		packageName: "community-ext",
		scope: "user",
	},
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	checkThirdPartyNpmUpdates.mockReset();
	updateThirdPartyNpmPackage.mockReset();
});

afterEach(() => {
	cleanup();
});

describe("NpmUpdateButtons", () => {
	it("checks updates, reveals Update to vX.Y.Z button, and invokes updateThirdPartyNpmPackage", async () => {
		const onChanged = vi.fn();
		const env: RowEnv = {
			rows: [],
			ctx: { skillNames: [], extensionNames: [], mcpNames: [] },
			cwd: "/work/demo",
			onChanged,
			onConfig: vi.fn(),
		};
		checkThirdPartyNpmUpdates.mockResolvedValue([
			{
				source: "npm:community-ext",
				packageName: "community-ext",
				scope: "user",
				currentVersion: "1.0.0",
				latestVersion: "1.5.2",
				updateAvailable: true,
			},
		]);
		updateThirdPartyNpmPackage.mockResolvedValue({
			receipt: {
				operation: "update",
				packageName: "community-ext",
				source: "npm:community-ext",
				scope: "user",
				status: "succeeded",
				effect: "current-session",
				version: "1.5.2",
				events: [],
			},
			previousVersion: "1.0.0",
			version: "1.5.2",
			configured: [{ source: "npm:community-ext", scope: "user" }],
		});

		render(<NpmUpdateButtons item={BASE_ITEM} env={env} />);
		fireEvent.click(screen.getByTestId(`v2-npm-check-${BASE_ITEM.id}`));

		const applyBtn = await screen.findByTestId(`v2-npm-apply-${BASE_ITEM.id}`);
		expect(applyBtn.textContent).toContain("v1.5.2");

		fireEvent.click(applyBtn);
		await waitFor(() =>
			expect(updateThirdPartyNpmPackage).toHaveBeenCalledWith("npm:community-ext", "user", "/work/demo"),
		);
		expect(onChanged).toHaveBeenCalledOnce();
	});

	it("renders nothing for non-third-party items without npmUpdate", () => {
		const env: RowEnv = {
			rows: [],
			ctx: { skillNames: [], extensionNames: [], mcpNames: [] },
			cwd: null,
			onChanged: vi.fn(),
			onConfig: vi.fn(),
		};
		const { container } = render(
			<NpmUpdateButtons item={{ ...BASE_ITEM, npmUpdate: undefined }} env={env} />,
		);
		expect(container.innerHTML).toBe("");
	});
});
