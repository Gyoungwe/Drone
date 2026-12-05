// @vitest-environment jsdom
import type { LoginEventPayload, LoginResult, ProviderInfo } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isSafeHttpUrl, useProviderLoginStore } from "../../stores/provider-login";
import { useSettingsStore } from "../../stores/settings";
import { startProviderLoginAndCheck } from "./ProviderAuthSection";
import { checkPhase, checkProvider, useProviderChecks } from "./provider-checks";
import {
	apiOptions,
	appendCustomModels,
	appendModelRows,
	canAppendModels,
	canSave,
	editorMode,
	initialForm,
	isPureOAuthProvider,
	sortLoginProviders,
	supportsInteractiveLogin,
	toCustomInput,
} from "./provider-editor";
import {
	filterLatestPerFamily,
	filterModels,
	formatContextWindow,
	formatTokens,
	modelFamily,
	parseContextWindow,
	splitModelIds,
} from "./provider-model-filter";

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
		expect(isPureOAuthProvider(antigravity)).toBe(true);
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

const ids = (models: { id: string }[]) => models.map((m) => m.id);
const catalog = [
	"claude-opus-5-5",
	"claude-opus-5",
	"claude-sonnet-4-5-20250929",
	"claude-sonnet-5-5",
	"claude-3-5-haiku-20241022",
	"claude-haiku-5-5",
	"gpt-5.1",
	"gpt-6-sol",
	"gpt-6.1-sol",
	"o4-mini",
	"o3-mini",
	"gemini-2.5-pro",
	"gemini-3-pro-preview",
	"gemini-2.5-flash",
].map((id, i) => ({ id, name: id.toUpperCase(), usageTokens: i % 3 === 0 ? 0 : i * 10 }));

describe("provider model picker logic", () => {
	it("detects product families and keeps the newest of each", () => {
		expect(modelFamily("claude-3-5-sonnet-20241022")).toEqual({
			family: "claude-sonnet",
			version: [3, 5],
			date: 20241022,
		});
		expect(modelFamily("anthropic/claude-opus-5-5").family).toBe("claude-opus");
		expect(modelFamily("deepseek-v3.2").family).toBe("deepseek");
		expect(ids(filterLatestPerFamily(catalog))).toEqual([
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-haiku-5-5",
			"gpt-5.1",
			"gpt-6.1-sol",
			"o4-mini",
			"gemini-3-pro-preview",
			"gemini-2.5-flash",
		]);
	});

	it("filters by selection, usage (descending) and search", () => {
		const hidden = new Set(["gpt-5.1", "o3-mini"]);
		expect(filterModels(catalog, "all", hidden)).toHaveLength(catalog.length);
		expect(ids(filterModels(catalog, "selected", hidden))).not.toContain("gpt-5.1");
		const used = filterModels(catalog, "usage", hidden);
		expect(used.every((m) => (m.usageTokens ?? 0) > 0)).toBe(true);
		expect(used.map((m) => m.usageTokens)).toEqual(
			[...used.map((m) => m.usageTokens)].sort((a, b) => (b ?? 0) - (a ?? 0)),
		);
		expect(ids(filterModels(catalog, "all", hidden, " GEMINI-2.5 "))).toEqual([
			"gemini-2.5-pro",
			"gemini-2.5-flash",
		]);
	});
});

describe("provider model picker formatting", () => {
	it("formats usage / context badges and parses context input", () => {
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(1234)).toBe("1.2k");
		expect(formatTokens(2_213_244_526)).toBe("2.2B");
		expect(formatContextWindow(200_000)).toBe("200k");
		expect(formatContextWindow(1_000_000)).toBe("1M");
		expect(formatContextWindow(1_048_576)).toBe("1M");
		expect(formatContextWindow(131_072)).toBe("128k");
		expect(parseContextWindow("200k")).toBe(200_000);
		expect(parseContextWindow("1.5M")).toBe(1_500_000);
		expect(parseContextWindow("200,000")).toBe(200_000);
		expect(parseContextWindow("100")).toBeNull();
		expect(parseContextWindow("20m")).toBeNull();
		expect(parseContextWindow("abc")).toBeNull();
	});

	it("splits pasted model ids and appends them to stored custom models", () => {
		expect(splitModelIds("a, b\nc，a\n gpt-x ", ["gpt-x"])).toEqual(["a", "b", "c"]);
		expect(canAppendModels(custom)).toBe(true);
		expect(canAppendModels({ ...custom, api: undefined })).toBe(false);
		expect(appendCustomModels(custom, ["new-1"])).toMatchObject({
			id: "youngwe",
			baseUrl: custom.baseUrl,
			models: [...(custom.customModels ?? []), { id: "new-1" }],
		});
		expect(appendCustomModels(custom, []).apiKey).toBeUndefined();
		expect(
			appendModelRows(
				[{ id: "", contextWindow: "", maxTokens: "", reasoning: false, imageInput: false }],
				["x"],
			),
		).toEqual([{ id: "x", contextWindow: "", maxTokens: "", reasoning: false, imageInput: false }]);
	});
});
