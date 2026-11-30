// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionsStore } from "../../stores/sessions";
import { RunConfigPicker } from "./RunConfigPicker";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("./ModelPicker", () => ({ ModelPicker: ({ row }: { row?: string }) => <span>{row}</span> }));
vi.mock("./ThinkingPicker", () => ({ ThinkingPicker: ({ row }: { row?: string }) => <span>{row}</span> }));
vi.mock("./PermissionPicker", () => ({
	PermissionPicker: ({ row }: { row?: string }) => <span>{row}</span>,
}));
vi.stubGlobal("React", React);
afterEach(cleanup);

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
