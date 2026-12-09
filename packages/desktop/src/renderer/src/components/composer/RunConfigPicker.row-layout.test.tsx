// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { RunConfigPicker } from "./RunConfigPicker";

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({ permissionGateOff: false });
	useSessionsStore.setState({
		activeSessionId: "sess-1",
		models: [
			{
				provider: "antigravity-acp",
				providerName: "Antigravity ACP",
				id: "gemini-4-neon-ultra-long-enterprise-preview-20261209",
				label: "Gemini 4 Neon Ultra Long Enterprise Preview Model Name",
				thinkingLevels: ["low", "medium", "high"],
			} as never,
		],
		currentModel: {
			provider: "antigravity-acp",
			modelId: "gemini-4-neon-ultra-long-enterprise-preview-20261209",
		},
		thinkingLevel: "medium",
		permissionModes: { "sess-1": "default" },
		sessions: [],
	});
});

afterEach(() => cleanup());

describe("RunConfigPicker row layout under long model names (#13)", () => {
	it("uses w-72 menu and keeps row labels nowrap + chevrons shrink-0 across model, effort, and permission rows", () => {
		render(<RunConfigPicker />);
		const trigger = screen.getByTestId("run-config-picker").querySelector("button");
		if (!trigger) throw new Error("expected trigger button");
		fireEvent.click(trigger);

		const menu = screen.getByRole("menu");
		expect(menu.className).toContain("w-72");

		for (const labelText of ["模型", "推理强度", "权限"]) {
			const label = screen.getByText(labelText);
			expect(label.className).toContain("shrink-0");
			expect(label.className).toContain("whitespace-nowrap");
			const rowBtn = label.closest("button");
			const chevron = rowBtn?.querySelector("svg");
			expect(chevron?.getAttribute("class")).toContain("shrink-0");
		}
	});
});
