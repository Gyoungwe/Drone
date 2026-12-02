import type { ProviderInfo } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSettingsStore } from "../../stores/settings";
import { checkPhase, checkProvider, useProviderChecks } from "./provider-checks";
import { apiOptions, canSave, editorMode, initialForm, toCustomInput } from "./provider-editor";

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

afterEach(() => {
	useProviderChecks.setState({ latency: {} });
});

describe("provider editor form", () => {
	it("picks the mode from the provider", () => {
		expect(editorMode(null)).toBe("new");
		expect(editorMode(custom)).toBe("custom");
		expect(editorMode({ ...custom, custom: false })).toBe("builtin");
	});

	it("prefills custom providers from models.json and never echoes the key", () => {
		const form = initialForm(custom);
		expect(form).toMatchObject({
			id: "youngwe",
			name: "Youngwe",
			baseUrl: "https://ai.example/v1",
			apiKey: "",
		});
		expect(form.models.map((m) => m.id)).toEqual(["gpt-x"]);
		expect(initialForm({ ...custom, name: "youngwe" }).name).toBe("");
	});

	it("requires id, endpoint and valid models for custom; builtin can always save", () => {
		const empty = initialForm(null);
		expect(canSave("new", empty)).toBe(false);
		expect(canSave("new", { ...initialForm(custom), id: "x" })).toBe(true);
		expect(canSave("builtin", empty)).toBe(true);
	});

	it("builds the custom provider input with trimmed values and optional key", () => {
		const input = toCustomInput({ ...initialForm(custom), name: "  ", apiKey: " sk-1 " });
		expect(input).toMatchObject({
			id: "youngwe",
			name: undefined,
			baseUrl: "https://ai.example/v1",
			apiKey: "sk-1",
		});
		expect(toCustomInput(initialForm(custom)).apiKey).toBeUndefined();
	});

	it("keeps an unknown stored protocol selectable", () => {
		expect(apiOptions("my-proto")[0]).toBe("my-proto");
		expect(apiOptions("openai-completions")).not.toContain("my-proto");
	});
});

describe("provider checks", () => {
	it("records the measured round trip next to the store's test result", async () => {
		const test = vi.fn(async () => undefined);
		useSettingsStore.setState({ test });
		const times = [100, 232];
		await checkProvider("deepseek", () => times.shift() ?? 0);
		expect(test).toHaveBeenCalledWith("deepseek");
		expect(useProviderChecks.getState().latency.deepseek).toBe(132);
	});

	it("maps store results to phases", () => {
		expect(checkPhase(undefined)).toBe("idle");
		expect(checkPhase("testing")).toBe("testing");
		expect(checkPhase({ ok: true })).toBe("ok");
		expect(checkPhase({ ok: false, error: "401" })).toBe("fail");
	});
});
