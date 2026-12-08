// @vitest-environment jsdom
import type { SlashCommandInfo } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { ModelPicker } from "./ModelPicker";
import { SlashMenu } from "./SlashMenu";

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({ open: false });
});

afterEach(() => {
	cleanup();
});

describe("ModelPicker (UX-018 / UX-037)", () => {
	it("shows friendly no-model label with warning dot and opens compact PopoverCard instead of full settings", () => {
		const openWith = vi.spyOn(useSettingsStore.getState(), "openWith").mockImplementation(() => undefined);
		act(() => {
			useSessionsStore.setState({
				activeSessionId: "s1",
				models: [],
				currentModel: { provider: "unknown", modelId: "unknown" },
				sessions: [],
			} as never);
		});
		render(<ModelPicker />);
		const trigger = screen.getByRole("button");
		expect(trigger.textContent).toContain("未选择模型");
		expect(screen.getByTestId("model-picker-warn-dot")).toBeTruthy();

		fireEvent.click(trigger);
		expect(openWith).not.toHaveBeenCalled();
		expect(screen.getByTestId("model-picker-empty-popover")).toBeTruthy();

		fireEvent.click(screen.getByTestId("model-picker-configure-btn"));
		expect(openWith).toHaveBeenCalledWith("models");
		openWith.mockRestore();
	});
});

describe("SlashMenu (UX-035)", () => {
	it("places built-in commands above the advanced toggle and localizes built-in descriptions", () => {
		const commands: SlashCommandInfo[] = [
			{ name: "compact", description: "Compress session context", source: "builtin", supported: true },
			{ name: "settings", description: "Open settings", source: "builtin", supported: true },
			{
				name: "ars-workflow",
				description: "Specialized template",
				source: "template",
				supported: true,
			},
		];
		const onToggle = vi.fn();
		const { container } = render(
			<SlashMenu
				commands={commands}
				query=""
				selectedIndex={0}
				onSelectedIndexChange={vi.fn()}
				onPick={vi.fn()}
				showSpecialized={false}
				onToggleSpecialized={onToggle}
			/>,
		);
		expect(screen.getByText("压缩当前会话上下文")).toBeTruthy();
		expect(screen.getByText("打开系统设置")).toBeTruthy();

		const builtinGroup = container.querySelector('[data-command-group="builtin"]');
		const advancedBtn = screen.getByRole("button", { name: /高级：全部原始技能/ });
		expect(builtinGroup).toBeTruthy();
		expect(
			(builtinGroup?.compareDocumentPosition(advancedBtn) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});
});
