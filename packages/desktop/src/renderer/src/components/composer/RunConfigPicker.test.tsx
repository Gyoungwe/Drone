// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { RunConfigPicker } from "./RunConfigPicker";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("./ModelPicker", () => ({ ModelPicker: ({ row }: { row?: string }) => <span>{row}</span> }));
vi.mock("./ThinkingPicker", () => ({ ThinkingPicker: ({ row }: { row?: string }) => <span>{row}</span> }));
vi.mock("./PermissionPicker", () => ({
	PermissionPicker: ({ row }: { row?: string }) => <span>{row}</span>,
}));
afterEach(() => {
	cleanup();
	useSettingsStore.setState({ open: false });
});

it("shows model and effort, and opens a menu with model, effort and permission rows only", () => {
	act(() => {
		useSessionsStore.setState({
			activeSessionId: "s1",
			models: [{ provider: "p", id: "m", label: "Model M" }],
			currentModel: { provider: "p", modelId: "m" },
			thinkingLevel: "high",
			sessions: [],
			permissionModes: {},
		} as never);
	});
	render(<RunConfigPicker />);
	const trigger = screen.getByRole("button");
	expect(trigger.textContent).toBe("Model M·thinkingLevels.high");
	fireEvent.click(trigger);
	const rows = screen.getByRole("menu").querySelectorAll(".run-config-row");
	expect([...rows].map((row) => row.textContent)).toEqual([
		"composer.config.model",
		"composer.config.effort",
		"composer.config.permission",
	]);
});

it("shows friendly no-model state with warning dot and hides thinking level for unknown/unknown", () => {
	const openWith = vi.spyOn(useSettingsStore.getState(), "openWith").mockImplementation(() => undefined);
	act(() => {
		useSessionsStore.setState({
			activeSessionId: "s1",
			models: [],
			currentModel: { provider: "unknown", modelId: "unknown" },
			thinkingLevel: "off",
			sessions: [],
			permissionModes: {},
		} as never);
	});
	render(<RunConfigPicker />);
	const trigger = screen.getByRole("button");
	expect(trigger.textContent).toBe("composer.noModelSelected");
	expect(screen.getByTestId("run-config-model-warn")).toBeTruthy();

	fireEvent.click(trigger);
	expect(openWith).not.toHaveBeenCalled();
	expect(screen.getByTestId("run-config-empty-popover")).toBeTruthy();

	fireEvent.click(screen.getByTestId("run-config-configure-btn"));
	expect(openWith).toHaveBeenCalledWith("models");
	openWith.mockRestore();
});

it("hides thinking level when the selected model only supports off", () => {
	act(() => {
		useSessionsStore.setState({
			activeSessionId: "s1",
			models: [{ provider: "p", id: "fast", label: "Fast Model", thinkingLevels: ["off"] }],
			currentModel: { provider: "p", modelId: "fast" },
			thinkingLevel: "off",
			sessions: [],
			permissionModes: {},
		} as never);
	});
	render(<RunConfigPicker />);
	expect(screen.getByRole("button").textContent).toBe("Fast Model");
});
