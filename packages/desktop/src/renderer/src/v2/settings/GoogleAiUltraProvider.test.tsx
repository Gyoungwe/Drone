// @vitest-environment jsdom
import type { ProviderInfo } from "@drone/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLanguage, useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { ProviderEditor } from "./ProviderEditor";
import { ProviderRow } from "./ProviderRow";
import { ProvidersTab } from "./ProvidersTab";
import { isPureOAuthProvider, sortLoginProviders } from "./provider-editor";

const googleAiUltra: ProviderInfo = {
	id: "google-ai-ultra",
	name: "Google AI Ultra plan",
	custom: false,
	configured: false,
	oauth: { loginLabel: "Sign in with Google (AI Ultra)", isSubscription: true },
	models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 1_048_576 }],
};

const antigravity: ProviderInfo = {
	id: "antigravity-acp",
	name: "Antigravity",
	custom: false,
	configured: false,
	oauth: { loginLabel: "Sign in with Google Antigravity", isSubscription: true },
	models: [],
};

beforeEach(async () => {
	await Promise.all([loadLanguage("zh"), loadLanguage("en")]);
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({
		providers: [],
		testResults: {},
		refresh: vi.fn(async () => undefined),
	});
	useSessionsStore.setState({ models: [], currentModel: null });
});

afterEach(() => cleanup());

describe("Google AI Ultra provider settings", () => {
	it("uses the pure OAuth form and the localized login label without API key or endpoint fields", async () => {
		useI18nStore.setState({ language: "en" });
		expect(isPureOAuthProvider(googleAiUltra)).toBe(true);
		render(<ProviderEditor provider={googleAiUltra} onClose={vi.fn()} onSaved={vi.fn()} />);

		expect(screen.getByTestId("v2-provider-auth-card").textContent).toContain(
			"Sign in with Google (AI Ultra)",
		);
		expect(screen.getByTestId("v2-provider-editor").textContent).toContain("Google AI Ultra");
		expect(screen.queryByLabelText("API Key")).toBeNull();
		expect(screen.queryByLabelText("Base URL")).toBeNull();
		expect(screen.queryByRole("button", { name: "Save and test" })).toBeNull();
	});

	it("shows a localized connected state without an email and renders Google's vendor glyph", () => {
		const connected = { ...googleAiUltra, configured: true, authLabel: "account@example.com" };
		const { container } = render(<ProviderRow provider={connected} onEdit={vi.fn()} />);

		expect(screen.getByTestId("v2-provider-google-ai-ultra").textContent).toContain("Google AI Ultra 已连接");
		expect(screen.getByTestId("v2-provider-google-ai-ultra").textContent).not.toContain(
			"account@example.com",
		);
		expect(screen.getByTestId("v2-provider-google-ai-ultra").textContent).toContain("Google AI Ultra");
		expect(container.querySelector(".v2-prov-icon svg")).toBeTruthy();
		expect(container.querySelector(".v2-prov-icon span")?.className).not.toContain("text-ink-2");
		expect(isPureOAuthProvider({ ...googleAiUltra, custom: true })).toBe(false);
	});

	it("includes Ultra in ProvidersTab's quick-login bar immediately after Antigravity", () => {
		const providers = [googleAiUltra, antigravity];
		useSettingsStore.setState({ providers });
		render(<ProvidersTab />);

		const quickBar = screen.getByTestId("v2-oauth-quick-bar");
		const ids = Array.from(quickBar.querySelectorAll("[data-testid^='v2-oauth-quick-']"), (node) =>
			node.getAttribute("data-testid"),
		);
		expect(ids).toEqual(["v2-oauth-quick-antigravity-acp", "v2-oauth-quick-google-ai-ultra"]);
		expect(screen.getByTestId("v2-oauth-quick-google-ai-ultra").textContent).toBe("Google AI Ultra");
		expect(screen.getByRole("option", { name: "Google AI Ultra" })).toBeTruthy();
		expect(sortLoginProviders(providers).map((provider) => provider.id)).toEqual([
			"antigravity-acp",
			"google-ai-ultra",
		]);
	});
});
