// @vitest-environment jsdom
import type { ProviderInfo } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { ProviderModelPicker } from "./ProviderModelPicker";

vi.stubGlobal("React", React);

const testProvider = vi.fn(async (_provider: string, modelId?: string) =>
	modelId === "claude-opus-5" ? { ok: false, error: "401 unauthorized" } : { ok: true, modelId },
);
vi.mock("../../api", () => ({ getPi: () => ({ testProvider }) }));

const anthropic: ProviderInfo = {
	id: "anthropic",
	name: "Anthropic",
	custom: false,
	configured: true,
	models: [
		{ id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1_000_000, usageTokens: 2_213_244_526 },
		{ id: "claude-opus-5", name: "Claude Opus 5", contextWindow: 200_000 },
		{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", imageInput: true, usageTokens: 900 },
	],
};

const setModelHidden = vi.fn(async () => undefined);
const setModelsHidden = vi.fn(async () => undefined);
const setModelOverride = vi.fn(async () => undefined);

beforeEach(() => {
	// jsdom 没有 Popover API：补最小实现（真实 Electron 走原生顶层 + light dismiss）
	HTMLElement.prototype.showPopover ??= function showPopover(this: HTMLElement) {
		this.dataset.open = "";
	};
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({
		modelPrefs: {
			hiddenModels: { anthropic: ["claude-opus-5"] },
			subagentModels: {},
			subagentThinking: {},
			backgroundReviewerModel: false,
		},
		setModelHidden,
		setModelsHidden,
		setModelOverride,
	});
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const chip = (id: string) => screen.getByTestId(`v2-model-chip-${id}`);

describe("V2 ProviderModelPicker", () => {
	it("renders enabled/hidden chips with usage + image badges and a descriptive tooltip", () => {
		render(<ProviderModelPicker provider={anthropic} />);
		expect(chip("claude-opus-5-5").getAttribute("aria-pressed")).toBe("true");
		expect(chip("claude-opus-5").getAttribute("aria-pressed")).toBe("false");
		expect(chip("claude-opus-5-5").textContent).toContain("2.2B");
		expect(chip("claude-sonnet-5-5").textContent).toContain("图");
		const tip = chip("claude-sonnet-5-5").getAttribute("title") ?? "";
		expect(tip).toContain("claude-sonnet-5-5");
		expect(tip).toContain("右键可单独测试");
		expect(screen.getByText("已选 2 / 3")).toBeTruthy();
	});

	it("left click toggles one model; filters drive Select all / Select none", () => {
		render(<ProviderModelPicker provider={anthropic} />);
		fireEvent.click(chip("claude-opus-5"));
		expect(setModelHidden).toHaveBeenCalledWith("anthropic", "claude-opus-5", false);

		fireEvent.click(screen.getByRole("button", { name: "仅看用量" }));
		expect(screen.queryByTestId("v2-model-chip-claude-opus-5")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "全不选" }));
		expect(setModelsHidden).toHaveBeenCalledWith("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"], true);

		fireEvent.click(screen.getByRole("button", { name: "每系最新" }));
		fireEvent.click(screen.getByRole("button", { name: "全选" }));
		expect(setModelsHidden).toHaveBeenLastCalledWith(
			"anthropic",
			["claude-opus-5-5", "claude-sonnet-5-5"],
			false,
		);

		fireEvent.click(screen.getByRole("button", { name: "供应商列表" }));
		fireEvent.change(screen.getByRole("searchbox", { name: "搜索模型" }), { target: { value: "sonnet" } });
		expect(screen.getAllByRole("listitem")).toHaveLength(1);
	});
});

describe("V2 ModelConfigPopover", () => {
	it("right click opens the model popover: single test, image switch and context window save", async () => {
		render(<ProviderModelPicker provider={anthropic} />);
		fireEvent.contextMenu(chip("claude-opus-5"), { clientX: 40, clientY: 60 });
		const pop = within(screen.getByTestId("v2-model-config-popover"));
		expect(pop.getByText("claude-opus-5")).toBeTruthy();

		fireEvent.click(pop.getByRole("button", { name: "单独测试这个模型" }));
		expect(testProvider).toHaveBeenCalledWith("anthropic", "claude-opus-5");
		await waitFor(() => expect(pop.getByRole("alert").textContent).toContain("401 unauthorized"));

		fireEvent.click(pop.getByRole("switch", { name: "图片模型（支持视觉 / 图片输入）" }));
		fireEvent.click(pop.getByRole("button", { name: "1M" }));
		fireEvent.click(pop.getByRole("button", { name: "保存模型设置" }));
		await waitFor(() =>
			expect(setModelOverride).toHaveBeenCalledWith({
				providerId: "anthropic",
				modelId: "claude-opus-5",
				imageInput: true,
				contextWindow: 1_000_000,
			}),
		);
		await waitFor(() => expect(screen.queryByTestId("v2-model-config-popover")).toBeNull());
	});

	it("rejects invalid context input, restores defaults and closes on Escape", async () => {
		const overridden = {
			...anthropic,
			models: [{ id: "claude-opus-5", name: "Claude Opus 5", contextWindow: 2048, hasOverride: true }],
		};
		render(<ProviderModelPicker provider={overridden} />);
		fireEvent.click(screen.getByRole("button", { name: "设置 Claude Opus 5" }));
		const pop = within(screen.getByTestId("v2-model-config-popover"));
		fireEvent.change(pop.getByRole("textbox"), { target: { value: "12" } });
		expect(pop.getByRole("button", { name: "保存模型设置" })).toHaveProperty("disabled", true);
		fireEvent.click(pop.getByRole("button", { name: "恢复默认参数" }));
		await waitFor(() =>
			expect(setModelOverride).toHaveBeenCalledWith({
				providerId: "anthropic",
				modelId: "claude-opus-5",
				imageInput: null,
				contextWindow: null,
				maxTokens: null,
			}),
		);
		fireEvent.click(screen.getByRole("button", { name: "设置 Claude Opus 5" }));
		fireEvent.keyDown(window, { key: "Escape" });
		expect(screen.queryByTestId("v2-model-config-popover")).toBeNull();
		fireEvent.contextMenu(chip("claude-opus-5"), { clientX: 40, clientY: 60 });
		expect(screen.getByTestId("v2-model-config-popover")).toBeTruthy();
		fireEvent.pointerDown(document.body);
		expect(screen.queryByTestId("v2-model-config-popover")).toBeNull();
	});
});
