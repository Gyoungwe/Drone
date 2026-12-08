// @vitest-environment jsdom
import type { ProviderInfo } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { ProvidersTab } from "./ProvidersTab";

const testProvider = vi.fn(async (_provider: string, modelId?: string) =>
	modelId === "claude-opus-5" ? { ok: false, error: "401 unauthorized" } : { ok: true, modelId },
);
vi.mock("../../api", () => ({
	getPi: () => ({
		testProvider,
		loadUiState: vi.fn(async () => ({})),
		getSummaryModel: vi.fn(async () => null),
		getSearchModel: vi.fn(async () => null),
		getTranslationModel: vi.fn(async () => null),
	}),
}));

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
const setProviderHidden = vi.fn(async () => undefined);
const setModelOverride = vi.fn(async () => undefined);
const syncProviderModels = vi.fn(async () => ({ synced: 3, total: 3 }));

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({
		providers: [anthropic],
		modelPrefs: {
			hiddenModels: { anthropic: ["claude-opus-5"] },
			subagentModels: {},
			subagentThinking: {},
			backgroundReviewerModel: false,
		},
		setModelHidden,
		setModelsHidden,
		setProviderHidden,
		setModelOverride,
		syncProviderModels,
	});
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const chip = (id: string) => screen.getByTestId(`v2-model-chip-${id}`);
const toggle = (id: string) => screen.getByTestId(`v2-model-toggle-${id}`);

describe("V2 ProviderModelPicker", () => {
	it("renders enabled/hidden chips with usage + image badges, no popover, and inline panel below", () => {
		render(<ProviderModelPicker provider={anthropic} />);
		expect(toggle("claude-opus-5-5").getAttribute("aria-pressed")).toBe("true");
		expect(toggle("claude-opus-5").getAttribute("aria-pressed")).toBe("false");
		expect(chip("claude-opus-5-5").textContent).toContain("2.2B");
		expect(chip("claude-sonnet-5-5").textContent).toContain("图");
		const tip = chip("claude-sonnet-5-5").getAttribute("title") ?? "";
		expect(tip).toContain("claude-sonnet-5-5");
		expect(tip).toContain("在下方直接测试");
		expect(screen.getByText("已选 2 / 3")).toBeTruthy();
		expect(screen.queryByTestId("v2-model-config-popover")).toBeNull();
		expect(screen.getByTestId("v2-model-inline-panel")).toBeTruthy();
	});

	it("left check toggles one model; filters drive Select all / Select none; sync button calls syncProviderModels with draft", async () => {
		const onSynced = vi.fn();
		render(
			<ProviderModelPicker
				provider={anthropic}
				draft={{ id: "anthropic", baseUrl: "https://relay.example/v1", apiKey: "sk-draft" }}
				onSynced={onSynced}
			/>,
		);
		fireEvent.click(toggle("claude-opus-5"));
		expect(setModelHidden).toHaveBeenCalledWith("anthropic", "claude-opus-5", false);

		fireEvent.click(screen.getByTestId("v2-sync-upstream-models"));
		await waitFor(() =>
			expect(syncProviderModels).toHaveBeenCalledWith({
				providerId: "anthropic",
				baseUrl: "https://relay.example/v1",
				apiKey: "sk-draft",
				api: undefined,
				name: undefined,
			}),
		);
		expect(onSynced).toHaveBeenCalledWith(anthropic.models);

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

describe("V2 ProviderModelPicker default-hide-all policy", () => {
	it("uses setProviderHidden when selecting none/all on unfiltered catalog and shows default-hidden hint", () => {
		useSettingsStore.setState({
			modelPrefs: {
				hiddenModels: {},
				hiddenProviders: ["anthropic"],
				shownModels: ["anthropic/claude-opus-5-5"],
				subagentModels: {},
				subagentThinking: {},
				backgroundReviewerModel: false,
			},
		});
		render(<ProviderModelPicker provider={anthropic} />);
		expect(screen.getByTestId("v2-provider-default-hidden-hint")).toBeTruthy();
		expect(screen.getByText("已选 1 / 3")).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "全不选" }));
		expect(setProviderHidden).toHaveBeenCalledWith("anthropic", true);

		fireEvent.click(screen.getByRole("button", { name: "全选" }));
		expect(setProviderHidden).toHaveBeenCalledWith("anthropic", false);
	});
});

describe("V2 ModelInlinePanel", () => {
	it("selects a model chip to test alone and save image/context overrides inline without any popup", async () => {
		render(<ProviderModelPicker provider={anthropic} />);
		fireEvent.click(chip("claude-opus-5"));
		const panel = within(screen.getByTestId("v2-model-inline-panel"));
		expect(panel.getByText("claude-opus-5")).toBeTruthy();

		fireEvent.click(panel.getByTestId("v2-test-selected-model"));
		expect(testProvider).toHaveBeenCalledWith("anthropic", "claude-opus-5");
		await waitFor(() =>
			expect(panel.getByRole("alert").textContent).toContain(
				"身份验证失败（401）：请检查 API 密钥或重新登录",
			),
		);

		fireEvent.click(panel.getByRole("switch", { name: "图片模型（支持图片输入）" }));
		fireEvent.click(panel.getByRole("radio", { name: "1M" }));
		fireEvent.click(panel.getByRole("button", { name: "保存模型设置" }));
		await waitFor(() =>
			expect(setModelOverride).toHaveBeenCalledWith({
				providerId: "anthropic",
				modelId: "claude-opus-5",
				imageInput: true,
				contextWindow: 1_000_000,
			}),
		);
		expect(screen.queryByTestId("v2-model-config-popover")).toBeNull();
	});

	it("rejects invalid context input and restores defaults inline", async () => {
		const overridden = {
			...anthropic,
			models: [{ id: "claude-opus-5", name: "Claude Opus 5", contextWindow: 2048, hasOverride: true }],
		};
		render(<ProviderModelPicker provider={overridden} />);
		const panel = within(screen.getByTestId("v2-model-inline-panel"));
		fireEvent.change(panel.getByRole("textbox"), { target: { value: "12" } });
		expect(panel.getByRole("button", { name: "保存模型设置" })).toHaveProperty("disabled", true);
		fireEvent.click(panel.getByRole("button", { name: "恢复默认参数" }));
		await waitFor(() =>
			expect(setModelOverride).toHaveBeenCalledWith({
				providerId: "anthropic",
				modelId: "claude-opus-5",
				imageInput: null,
				contextWindow: null,
				maxTokens: null,
			}),
		);
	});
});

describe("ProvidersTab empty-model placeholder (UX-017)", () => {
	it("shows clear placeholder in primary model select when no authenticated models exist", async () => {
		useSessionsStore.setState({ models: [], currentModel: null });
		useSettingsStore.setState({ providers: [], refresh: vi.fn(async () => undefined) });
		render(<ProvidersTab />);
		const select = (await screen.findByLabelText("主推理模型")) as HTMLSelectElement;
		expect(select.disabled).toBe(true);
		expect(Array.from(select.options).map((o) => o.textContent)).toContain("请先配置模型提供商");
	});
});
