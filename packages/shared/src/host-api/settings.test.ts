import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { channelOf } from "./define";
import { SettingsContract } from "./settings";

describe("SettingsContract", () => {
	it("keeps provider and model preference channels stable", () => {
		expect(channelOf(SettingsContract, "listProviders")).toBe("settings:listProviders");
		expect(channelOf(SettingsContract, "setModelHidden")).toBe("settings:setModelHidden");
		expect(Check(SettingsContract.methods.listProviders.args, [])).toBe(true);
		expect(Check(SettingsContract.methods.listProviders.args, [{ forceNetwork: true }])).toBe(true);
		expect(Check(SettingsContract.methods.listProviders.args, [{ forceNetwork: "yes" }])).toBe(false);
		expect(Check(SettingsContract.methods.setModelHidden.args, ["openai", "gpt-5", true])).toBe(true);
		expect(Check(SettingsContract.methods.setModelHidden.args, ["", "gpt-5", true])).toBe(false);
		expect(Check(SettingsContract.methods.setSubagentModel.args, ["reviewer", null])).toBe(true);
	});

	it("declares the provider login event on its existing channel", () => {
		expect(Object.keys(SettingsContract.events)).toEqual(["loginEvent"]);
		expect(channelOf(SettingsContract, "loginEvent")).toBe("settings:loginEvent");
	});

	it("rejects malformed provider inputs before backend invocation", () => {
		expect(
			Check(SettingsContract.methods.addCustomProvider.args, [
				{ id: "x", baseUrl: "https://x", api: "openai", models: [] },
			]),
		).toBe(true);
		expect(
			Check(SettingsContract.methods.addCustomProvider.args, [
				{ id: "x", baseUrl: "file:///x", api: "openai" },
			]),
		).toBe(false);
	});

	it("validates single-model overrides (null clears, bounded integers)", () => {
		const args = SettingsContract.methods.setProviderModelOverride.args;
		expect(channelOf(SettingsContract, "setProviderModelOverride")).toBe("settings:setProviderModelOverride");
		expect(
			Check(args, [{ providerId: "openai", modelId: "gpt-5", imageInput: true, contextWindow: 200_000 }]),
		).toBe(true);
		expect(
			Check(args, [{ providerId: "openai", modelId: "gpt-5", imageInput: null, contextWindow: null }]),
		).toBe(true);
		expect(Check(args, [{ providerId: "openai", modelId: "gpt-5", contextWindow: 512 }])).toBe(false);
		expect(Check(args, [{ providerId: "openai", modelId: "gpt-5", contextWindow: 20_000_000 }])).toBe(false);
		expect(Check(args, [{ providerId: "openai", modelId: "gpt-5", contextWindow: 1.5e5 + 0.5 }])).toBe(false);
		expect(Check(args, [{ providerId: "", modelId: "gpt-5" }])).toBe(false);
		expect(Check(args, [{ providerId: "openai", modelId: "gpt-5", extra: 1 }])).toBe(false);
	});

	it("validates syncProviderModels channel and optional draft fields", () => {
		const args = SettingsContract.methods.syncProviderModels.args;
		expect(channelOf(SettingsContract, "syncProviderModels")).toBe("settings:syncProviderModels");
		expect(Check(args, [{ providerId: "openai" }])).toBe(true);
		expect(
			Check(args, [
				{
					providerId: "relay",
					baseUrl: "https://relay.example/v1",
					apiKey: "sk-123",
					api: "openai-completions",
					name: "Relay",
				},
			]),
		).toBe(true);
		expect(Check(args, [{ providerId: "" }])).toBe(false);
		expect(Check(args, [{ providerId: "openai", unknownField: true }])).toBe(false);
	});
});
