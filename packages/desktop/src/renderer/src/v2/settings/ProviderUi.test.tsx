// @vitest-environment jsdom
import type { ProviderInfo } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useConfirmStore } from "../confirm-store";
import { ProviderEditor } from "./ProviderEditor";
import { ProviderRow } from "./ProviderRow";
import { useProviderChecks } from "./provider-checks";

vi.stubGlobal("React", React);

const deepseek: ProviderInfo = {
	id: "deepseek",
	name: "DeepSeek",
	custom: false,
	configured: true,
	models: [{ id: "v4-flash", name: "DeepSeek V4.1 Flash" }],
};
const custom: ProviderInfo = {
	id: "youngwe",
	name: "Youngwe",
	custom: true,
	configured: true,
	baseUrl: "https://ai.example/v1",
	api: "openai-completions",
	customModels: [{ id: "gpt-x" }],
	models: [{ id: "gpt-x", name: "GPT X" }],
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({ testResults: {} });
});
afterEach(() => {
	cleanup();
	useConfirmStore.getState().settle(false);
	useProviderChecks.setState({ latency: {} });
});

describe("V2 ProviderRow", () => {
	it("shows the vendor icon, the hint while idle, and opens the editor", () => {
		const onEdit = vi.fn();
		render(<ProviderRow provider={deepseek} onEdit={onEdit} />);
		const row = screen.getByTestId("v2-provider-deepseek");
		expect(row.querySelector(".v2-prov-icon svg")).toBeTruthy();
		expect(row.textContent).toContain("官方接口");
		fireEvent.click(screen.getByRole("button", { name: "编辑" }));
		expect(onEdit).toHaveBeenCalledWith(deepseek);
	});

	it("progress → done: checking line with stream, then the lit success line with model and latency", () => {
		render(<ProviderRow provider={deepseek} onEdit={vi.fn()} />);
		act(() => useSettingsStore.setState({ testResults: { deepseek: "testing" } }));
		expect(screen.getByText("正在检测连通…")).toBeTruthy();
		expect(screen.getByRole("progressbar")).toBeTruthy();

		act(() => {
			useProviderChecks.setState({ latency: { deepseek: 132 } });
			useSettingsStore.setState({ testResults: { deepseek: { ok: true, modelId: "v4-flash" } } });
		});
		expect(screen.getByTestId("v2-provider-ok").textContent).toBe(
			"连通正常 · DeepSeek V4.1 Flash 已回复 · 132 ms",
		);
		expect(screen.getByTestId("v2-provider-deepseek").textContent).toContain("已连通");
	});

	it("failure shows the reason and promotes Edit to the primary action", () => {
		render(<ProviderRow provider={deepseek} onEdit={vi.fn()} />);
		act(() =>
			useSettingsStore.setState({ testResults: { deepseek: { ok: false, error: "401 invalid key" } } }),
		);
		expect(screen.getByRole("alert").textContent).toBe("连接失败：401 invalid key");
		expect(screen.getByRole("button", { name: "编辑" }).className).toContain("is-primary");
	});
});

describe("V2 ProviderEditor", () => {
	it("saves a builtin endpoint override with an optional key, then hands the id back for testing", async () => {
		const setProviderBaseUrl = vi.fn(async () => undefined);
		useSettingsStore.setState({ setProviderBaseUrl });
		const onSaved = vi.fn();
		render(<ProviderEditor provider={deepseek} onClose={vi.fn()} onSaved={onSaved} />);
		fireEvent.change(screen.getByPlaceholderText("官方地址"), { target: { value: " https://relay/v1 " } });
		fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith("deepseek"));
		expect(setProviderBaseUrl).toHaveBeenCalledWith("deepseek", "https://relay/v1", undefined);
	});

	it("keeps the dialog open and shows the store error when saving fails", async () => {
		useSettingsStore.setState({
			updateCustom: vi.fn(async () => Promise.reject(new Error("models.json is read-only"))),
		});
		const onSaved = vi.fn();
		render(<ProviderEditor provider={custom} onClose={vi.fn()} onSaved={onSaved} />);
		fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
		expect((await screen.findByRole("alert")).textContent).toContain("models.json is read-only");
		expect(onSaved).not.toHaveBeenCalled();
	});

	it("deletes a custom provider only after the V2 confirm", async () => {
		const removeCustom = vi.fn(async () => undefined);
		useSettingsStore.setState({ removeCustom });
		const onClose = vi.fn();
		render(<ProviderEditor provider={custom} onClose={onClose} onSaved={vi.fn()} />);
		fireEvent.click(screen.getByRole("button", { name: "删除提供商" }));
		await waitFor(() => expect(useConfirmStore.getState().pending?.danger).toBe(true));
		act(() => useConfirmStore.getState().settle(true));
		await waitFor(() => expect(removeCustom).toHaveBeenCalledWith("youngwe"));
		expect(onClose).toHaveBeenCalled();
	});

	it("new custom endpoint cannot be saved until id, endpoint and a model are filled", () => {
		render(<ProviderEditor provider={null} onClose={vi.fn()} onSaved={vi.fn()} />);
		expect(screen.getByRole("button", { name: "保存并测试" })).toHaveProperty("disabled", true);
		expect(screen.queryByRole("button", { name: "删除提供商" })).toBeNull();
	});
});
