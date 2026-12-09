// @vitest-environment jsdom
import type { ProviderInfo } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { DEFAULT_SEARCH_MODEL, parseRef, refKey } from "./default-models";
import { providerStatus } from "./ProviderRow";
import { resolveSettingsTab } from "./settings-tabs";
import { applyV2Prefs, DEFAULT_V2_PREFS, parseV2Prefs } from "./v2-prefs";

describe("resolveSettingsTab", () => {
	it("maps legacy categories onto the three V2 tabs, folding general into appearance", () => {
		expect(resolveSettingsTab("general")).toEqual({ tab: "appearance" });
		expect(resolveSettingsTab("appearance")).toEqual({ tab: "appearance" });
		expect(resolveSettingsTab("models")).toEqual({ tab: "providers" });
		expect(resolveSettingsTab("about")).toEqual({ tab: "about" });
	});

	it("reports categories that moved to Skills & connections", () => {
		expect(resolveSettingsTab("permissions")).toEqual({ tab: "appearance", moved: "permissions" });
		expect(resolveSettingsTab("plugin:x:y")).toEqual({ tab: "appearance", moved: "plugin:x:y" });
	});
});

describe("V2 prefs", () => {
	it("parses stored prefs field by field, migrates legacy readerFontSize, and falls back on bad values", () => {
		expect(parseV2Prefs(null)).toEqual(DEFAULT_V2_PREFS);
		expect(parseV2Prefs("{oops")).toEqual(DEFAULT_V2_PREFS);
		expect(parseV2Prefs(JSON.stringify({ homeHorizon: false, readerFontSize: 14 }))).toEqual({
			homeHorizon: false,
			uiFontScale: "sm",
			codeFontScale: "md",
		});
		expect(parseV2Prefs(JSON.stringify({ homeHorizon: true, readerFontSize: 15 }))).toEqual({
			homeHorizon: true,
			uiFontScale: "md",
			codeFontScale: "md",
		});
		expect(parseV2Prefs(JSON.stringify({ homeHorizon: false, readerFontSize: 16 }))).toEqual({
			homeHorizon: false,
			uiFontScale: "lg",
			codeFontScale: "md",
		});
		expect(
			parseV2Prefs(
				JSON.stringify({ homeHorizon: true, readerFontSize: 14, uiFontScale: "xl", codeFontScale: "sm" }),
			),
		).toEqual({
			homeHorizon: true,
			uiFontScale: "xl",
			codeFontScale: "sm",
		});
		expect(
			parseV2Prefs(JSON.stringify({ homeHorizon: "no", readerFontSize: 13, uiFontScale: "huge" })),
		).toEqual(DEFAULT_V2_PREFS);
	});

	it("applies prefs to the root as a data attribute and synced UI/reader/code font-size variables", () => {
		const root = document.createElement("div");
		applyV2Prefs({ homeHorizon: true, uiFontScale: "md", codeFontScale: "md" }, root);
		expect(root.dataset.homeHorizon).toBe("on");
		expect(root.style.getPropertyValue("--v2-ui-font-size")).toBe("14px");
		expect(root.style.getPropertyValue("--v2-reader-font-size")).toBe("15px");
		expect(root.style.getPropertyValue("--v2-code-font-size")).toBe("13px");

		applyV2Prefs({ homeHorizon: false, uiFontScale: "lg", codeFontScale: "sm" }, root);
		expect(root.dataset.homeHorizon).toBe("off");
		expect(root.style.getPropertyValue("--v2-ui-font-size")).toBe("15px");
		expect(root.style.getPropertyValue("--v2-reader-font-size")).toBe("16px");
		expect(root.style.getPropertyValue("--v2-code-font-size")).toBe("12px");

		applyV2Prefs({ homeHorizon: true, uiFontScale: "xl", codeFontScale: "xl" }, root);
		expect(root.style.getPropertyValue("--v2-ui-font-size")).toBe("16px");
		expect(root.style.getPropertyValue("--v2-reader-font-size")).toBe("17px");
		expect(root.style.getPropertyValue("--v2-code-font-size")).toBe("15px");
	});
});

describe("providerStatus", () => {
	const provider = (configured: boolean) =>
		({ id: "p", name: "P", custom: false, configured, models: [] }) as ProviderInfo;

	it("prefers the live test state, then whether credentials exist", () => {
		expect(providerStatus(provider(true), "testing").tone).toBe("working");
		expect(providerStatus(provider(false), { ok: true }).key).toBe("settings.v2.providers.connected");
		expect(providerStatus(provider(true), { ok: false, error: "401" }).tone).toBe("err");
		expect(providerStatus(provider(true), undefined).key).toBe("settings.v2.providers.configured");
		expect(providerStatus(provider(false), undefined).tone).toBe("idle");
	});
});

describe("model refs", () => {
	it("round-trips provider/model keys", () => {
		expect(refKey({ provider: "deepseek", modelId: "v4/flash" })).toBe("deepseek/v4/flash");
		expect(parseRef("deepseek/v4/flash")).toEqual({ provider: "deepseek", modelId: "v4/flash" });
		expect(parseRef("")).toBeNull();
		expect(DEFAULT_SEARCH_MODEL).toBe("deepseek/deepseek-flash");
	});
});
