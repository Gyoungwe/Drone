// @vitest-environment jsdom
import type { LoginEventPayload, LoginResult, ProviderInfo } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isSafeHttpUrl, useProviderLoginStore } from "../../stores/provider-login";
import { useSettingsStore } from "../../stores/settings";
import { startProviderLoginAndCheck } from "./ProviderAuthSection";
import { checkPhase, checkProvider, useProviderChecks } from "./provider-checks";
import {
	apiOptions,
	canSave,
	editorMode,
	initialForm,
	isPureOAuthProvider,
	sortLoginProviders,
	supportsInteractiveLogin,
	toCustomInput,
} from "./provider-editor";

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

describe("provider auth classification", () => {
	it("classifies interactive-login, pure-OAuth, and login-provider sort order", () => {
		const oauthProv: ProviderInfo = {
			id: "openai-codex",
			name: "OpenAI Codex",
			custom: false,
			configured: false,
			oauth: { loginLabel: "Sign in with ChatGPT", isSubscription: true },
			models: [],
		};
		const antigravity: ProviderInfo = {
			id: "antigravity-acp",
			name: "Antigravity",
			custom: false,
			configured: false,
			oauth: { loginLabel: "Sign in with Google", isSubscription: true },
			models: [],
		};
		const vertex: ProviderInfo = {
			id: "google-vertex",
			name: "Google Vertex",
			custom: false,
			configured: false,
			apiKeyLogin: true,
			models: [],
		};
		expect(supportsInteractiveLogin(oauthProv)).toBe(true);
		expect(supportsInteractiveLogin(vertex)).toBe(true);
		expect(supportsInteractiveLogin(custom)).toBe(false);
		expect(supportsInteractiveLogin({ ...custom, apiKeyLogin: true })).toBe(false);
		expect(isPureOAuthProvider(oauthProv)).toBe(true);
		expect(isPureOAuthProvider(antigravity)).toBe(false);
		expect(isPureOAuthProvider(vertex)).toBe(false);
		expect(sortLoginProviders([vertex, oauthProv, antigravity]).map((p) => p.id)).toEqual([
			"antigravity-acp",
			"openai-codex",
			"google-vertex",
		]);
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

describe("provider login URL validation", () => {
	it("validates http(s) URLs strictly and rejects dangerous schemes", () => {
		expect(isSafeHttpUrl("https://accounts.google.com/o/oauth2/auth")).toBe(true);
		expect(isSafeHttpUrl("http://127.0.0.1:8080/callback")).toBe(true);
		expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
		expect(isSafeHttpUrl("file:///etc/passwd")).toBe(false);
		expect(isSafeHttpUrl("data:text/html,hi")).toBe(false);
		expect(isSafeHttpUrl("not a url")).toBe(false);
	});

	it("skips checkProvider when login returns cancelled even if providers reference changed", async () => {
		const provA: ProviderInfo = {
			id: "anthropic",
			name: "Anthropic",
			custom: false,
			configured: true,
			oauth: {},
			models: [],
		};
		const test = vi.fn(async () => undefined);
		useSettingsStore.setState({ providers: [provA], test });
		useProviderLoginStore.setState({
			login: null,
			startProviderLogin: vi.fn(async () => {
				useSettingsStore.setState({ providers: [provA] });
				return false;
			}),
		});
		await startProviderLoginAndCheck(provA);
		expect(test).not.toHaveBeenCalled();
	});
});

describe("provider login stale settlement guard", () => {
	it("prevents stale login settlement from overwriting a newer login and blocks unsafe auth_url", async () => {
		let resolveFirst: ((value: LoginResult) => void) | undefined;
		let eventHandler: ((payload: LoginEventPayload) => void) | undefined;
		const openExternal = vi.fn(async () => undefined);
		const origPi = (window as unknown as { pi?: unknown }).pi;
		(window as unknown as { pi?: unknown }).pi = {
			openExternal,
			onProviderLoginEvent: (cb: (payload: LoginEventPayload) => void) => {
				eventHandler = cb;
				return () => undefined;
			},
			startProviderLogin: vi
				.fn<() => Promise<LoginResult>>()
				.mockImplementationOnce(
					() =>
						new Promise<LoginResult>((r) => {
							resolveFirst = r;
						}),
				)
				.mockImplementationOnce(() => new Promise<LoginResult>(() => undefined)),
			cancelProviderLogin: vi.fn(async () => undefined),
		};
		const provA: ProviderInfo = {
			id: "anthropic",
			name: "A",
			custom: false,
			configured: false,
			oauth: {},
			models: [],
		};
		const provB: ProviderInfo = {
			id: "openai",
			name: "B",
			custom: false,
			configured: false,
			oauth: {},
			models: [],
		};
		try {
			useProviderLoginStore.setState({ login: null });
			const firstPromise = useProviderLoginStore.getState().startProviderLogin(provA);
			const firstId = useProviderLoginStore.getState().login?.loginId ?? "";
			eventHandler?.({
				loginId: firstId,
				kind: "event",
				event: { type: "auth_url", url: "javascript:alert(1)" },
			});
			expect(openExternal).not.toHaveBeenCalled();

			useProviderLoginStore.setState({ login: null });
			void useProviderLoginStore.getState().startProviderLogin(provB);
			const secondId = useProviderLoginStore.getState().login?.loginId;

			resolveFirst?.({ ok: false, error: "stale error" });
			expect(await firstPromise).toBe(false);
			expect(useProviderLoginStore.getState().login?.loginId).toBe(secondId);
			expect(useProviderLoginStore.getState().login?.error).toBeUndefined();
		} finally {
			useProviderLoginStore.setState({ login: null });
			(window as unknown as { pi?: unknown }).pi = origPi;
		}
	});
});
