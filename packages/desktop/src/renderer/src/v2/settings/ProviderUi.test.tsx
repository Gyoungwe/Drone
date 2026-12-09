// @vitest-environment jsdom
import type { ProviderInfo } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoginDialog } from "../../components/settings/providers/LoginDialog";
import { ProviderVendorIcon } from "../../components/settings/providers/ProviderVendorIcon";
import { loadLanguage, useI18nStore } from "../../i18n";
import { useProviderLoginStore } from "../../stores/provider-login";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useConfirmStore } from "../confirm-store";
import { ProviderEditor } from "./ProviderEditor";
import { ProviderRow } from "./ProviderRow";
import { ProvidersTab } from "./ProvidersTab";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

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

const antigravity: ProviderInfo = {
	id: "antigravity-acp",
	name: "Antigravity",
	custom: false,
	configured: false,
	oauth: { loginLabel: "Sign in with Google Antigravity", isSubscription: true },
	models: [],
};
const codex: ProviderInfo = {
	id: "openai-codex",
	name: "OpenAI Codex",
	custom: false,
	configured: false,
	oauth: { loginLabel: "Sign in with ChatGPT Plus/Pro", isSubscription: true },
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

beforeEach(async () => {
	await Promise.all([loadLanguage("zh"), loadLanguage("en")]);
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({ testResults: {}, providers: [], refresh: vi.fn(async () => undefined) });
	useSessionsStore.setState({ models: [], currentModel: null });
	useProviderLoginStore.setState({ login: null });
});
afterEach(() => {
	cleanup();
	useConfirmStore.getState().settle(false);
	useSettingsStore.setState({ testLatency: {} });
	useProviderLoginStore.setState({ login: null });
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
			useSettingsStore.setState({ testLatency: { deepseek: 132 } });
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
		expect(screen.getByRole("alert").textContent).toBe(
			"连接失败：身份验证失败（401）：请检查 API 密钥或重新登录",
		);
		expect(screen.getByRole("button", { name: "编辑" }).className).toContain("v2-btn--primary");
	});

	it("localizes oauth loginLabel and local authLabel in both zh and en", () => {
		const agy = {
			...antigravity,
			configured: true,
			oauth: { loginLabel: "Sign in with Google", isSubscription: true },
			authLabel: "本机已登录 (u@b.c)",
		};
		render(<ProviderRow provider={agy} onEdit={vi.fn()} />);
		const el = () => screen.getByTestId("v2-provider-antigravity-acp").textContent;
		const badge = () => screen.getByTestId("v2-provider-auth-antigravity-acp").textContent;
		expect(el()).toContain("使用 Google 账号登录");
		expect(badge()).toBe("本机已登录 (u@b.c)");
		act(() => useI18nStore.setState({ language: "en" }));
		expect(el()).toContain("Sign in with Google");
		expect(badge()).toBe("Signed in locally (u@b.c)");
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

describe("V2 ProviderEditor OAuth & Cloud Auth", () => {
	it("treats antigravity-acp as key-less OAuth: login card + model picker, no endpoint/key fields", () => {
		const onStartLogin = vi.fn();
		render(
			<ProviderEditor
				provider={antigravity}
				onClose={vi.fn()}
				onSaved={vi.fn()}
				onStartLogin={onStartLogin}
			/>,
		);
		expect(screen.getByTestId("v2-provider-auth-card").textContent).toContain(
			"Sign in with Google Antigravity",
		);
		expect(screen.queryByTestId("v2-provider-divider")).toBeNull();
		expect(screen.queryByLabelText("API Key")).toBeNull();
		expect(screen.getByTestId("v2-provider-model-picker")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "使用官方账号登录" }));
		expect(onStartLogin).toHaveBeenCalledWith(antigravity);
	});

	it("hides API key fields and Save button for pure-OAuth providers like openai-codex", () => {
		const onStartLogin = vi.fn();
		render(
			<ProviderEditor provider={codex} onClose={vi.fn()} onSaved={vi.fn()} onStartLogin={onStartLogin} />,
		);
		expect(screen.getByTestId("v2-provider-auth-card").textContent).toContain("无需填写 API Key");
		expect(screen.queryByRole("button", { name: "保存并测试" })).toBeNull();
		expect(screen.queryByLabelText("API Key")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "使用官方账号登录" }));
		expect(onStartLogin).toHaveBeenCalledWith(codex);
	});

	it("supports interactive cloud login (apiKeyLogin) in ProviderEditor for google-vertex", () => {
		const onStartLogin = vi.fn();
		render(
			<ProviderEditor provider={vertex} onClose={vi.fn()} onSaved={vi.fn()} onStartLogin={onStartLogin} />,
		);
		expect(screen.getByTestId("v2-provider-auth-card").textContent).toContain("云账号交互认证");
		fireEvent.click(screen.getByRole("button", { name: "使用云账号登录" }));
		expect(onStartLogin).toHaveBeenCalledWith(vertex);
	});
});

describe("V2 OAuth Quick Bar & Expired Re-Login", () => {
	it("shows authLabel badge and promotes 1-click Re-login on expired OAuth 401 failure", async () => {
		const expiredOAuth: ProviderInfo = {
			...antigravity,
			configured: true,
			authSource: "oauth",
			authLabel: "OAuth",
		};
		const startProviderLogin = vi.fn(async () => true);
		useProviderLoginStore.setState({ startProviderLogin });
		render(<ProviderRow provider={expiredOAuth} onEdit={vi.fn()} />);

		expect(screen.getByTestId("v2-provider-auth-antigravity-acp").textContent).toBe("OAuth");
		const reloginBtn = screen.getByRole("button", { name: "重新登录" });
		expect(reloginBtn.className).not.toContain("v2-btn--primary");

		act(() =>
			useSettingsStore.setState({
				testResults: { "antigravity-acp": { ok: false, error: "401 OAuth refresh failed" } },
			}),
		);
		expect(screen.getByRole("button", { name: "重新登录" }).className).toContain("v2-btn--primary");
		expect(screen.getByRole("button", { name: "编辑" }).className).not.toContain("v2-btn--primary");

		fireEvent.click(screen.getByRole("button", { name: "重新登录" }));
		await waitFor(() => expect(startProviderLogin).toHaveBeenCalledWith(expiredOAuth));
	});

	it("always offers Re-login for configured interactive providers (Antigravity local CLI login)", async () => {
		const startProviderLogin = vi.fn(async () => true);
		useProviderLoginStore.setState({ startProviderLogin });
		const local = { ...antigravity, configured: true, authSource: "本机已登录 (a@b.c)" };
		render(<ProviderRow provider={local} onEdit={vi.fn()} />);
		fireEvent.click(screen.getByRole("button", { name: "重新登录" }));
		await waitFor(() => expect(startProviderLogin).toHaveBeenCalledWith(local));
	});

	it("exposes Login button directly on ProviderRow for unconfigured google-vertex apiKeyLogin", async () => {
		const startProviderLogin = vi.fn(async () => true);
		useProviderLoginStore.setState({ startProviderLogin });
		render(<ProviderRow provider={vertex} onEdit={vi.fn()} />);
		fireEvent.click(screen.getByRole("button", { name: "登录" }));
		await waitFor(() => expect(startProviderLogin).toHaveBeenCalledWith(vertex));
	});
});

describe("V2 OAuth Quick Bar", () => {
	it("renders quick-login pills for all unconfigured OAuth/cloud providers and auto-checks after login", async () => {
		const providers: ProviderInfo[] = [
			deepseek,
			antigravity,
			codex,
			vertex,
			{
				id: "github-copilot",
				name: "GitHub Copilot",
				custom: false,
				configured: false,
				oauth: {},
				models: [],
			},
			{ id: "kimi-coding", name: "Kimi", custom: false, configured: false, oauth: {}, models: [] },
			{ id: "xai", name: "xAI", custom: false, configured: false, oauth: {}, models: [] },
			{ id: "meta", name: "Meta", custom: false, configured: false, oauth: {}, models: [] },
			{ id: "radius", name: "Radius", custom: false, configured: false, oauth: {}, models: [] },
			{ id: "openrouter", name: "OpenRouter", custom: false, configured: false, oauth: {}, models: [] },
		];
		const test = vi.fn(async () => undefined);
		const startProviderLogin = vi.fn(async (target: ProviderInfo) => {
			useSettingsStore.setState({
				providers: providers.map((p) =>
					p.id === target.id ? { ...p, configured: true, authSource: "oauth" } : p,
				),
			});
			return true;
		});
		useSettingsStore.setState({ providers, test });
		useProviderLoginStore.setState({ startProviderLogin });

		render(<ProvidersTab />);
		expect(screen.getByTestId("v2-oauth-quick-bar")).toBeTruthy();
		for (const id of [
			"antigravity-acp",
			"openai-codex",
			"github-copilot",
			"kimi-coding",
			"xai",
			"meta",
			"radius",
			"openrouter",
			"google-vertex",
		]) {
			expect(screen.getByTestId(`v2-oauth-quick-${id}`)).toBeTruthy();
		}

		fireEvent.click(screen.getByTestId("v2-oauth-quick-antigravity-acp"));
		await waitFor(() => expect(startProviderLogin).toHaveBeenCalledWith(antigravity));
		await waitFor(() => expect(test).toHaveBeenCalledWith("antigravity-acp"));
	});
});

describe("LoginDialog & ProviderVendorIcon", () => {
	it("copies device codes and submits manual loopback URL prompts", async () => {
		const writeText = vi.fn(async () => undefined);
		Object.assign(navigator, { clipboard: { writeText } });
		const respondLoginPrompt = vi.fn();
		useProviderLoginStore.setState({
			respondLoginPrompt,
			cancelProviderLogin: vi.fn(),
			login: {
				loginId: "l-1",
				providerId: "antigravity-acp",
				providerName: "Antigravity",
				loginKind: "oauth",
				deviceCode: { userCode: "ABCD-1234", verificationUri: "https://example.com/device" },
				pendingPrompt: { promptId: "p-1", prompt: { type: "manual_code", message: "Paste redirect URL" } },
			},
		});
		render(<LoginDialog />);
		fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
		await waitFor(() => expect(writeText).toHaveBeenCalledWith("ABCD-1234"));
		fireEvent.change(screen.getByLabelText("Paste redirect URL"), {
			target: { value: "http://localhost:8080/cb?code=ok" },
		});
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		expect(respondLoginPrompt).toHaveBeenCalledWith("http://localhost:8080/cb?code=ok");
	});

	it("renders dedicated non-muted vendor icons for all official OAuth and cloud providers", () => {
		const vendors = [
			"antigravity-acp",
			"openai-codex",
			"github-copilot",
			"openrouter",
			"kimi-coding",
			"xai",
			"meta",
			"radius",
			"google-vertex",
			"amazon-bedrock",
		];
		for (const id of vendors) {
			const { container, unmount } = render(<ProviderVendorIcon providerId={id} name={id} />);
			expect(container.querySelector("span")?.className).toContain("text-ink");
			expect(container.querySelector("span")?.className).not.toContain("text-ink-2");
			unmount();
		}
	});
});

describe("LoginDialog URL protocol guard", () => {
	it("blocks non-http(s) URLs in LoginDialog and ignores cancelled login checks", async () => {
		const openExternal = vi.fn(async () => undefined);
		const origPi = (window as unknown as { pi?: unknown }).pi;
		(window as unknown as { pi?: unknown }).pi = { openExternal };
		try {
			useProviderLoginStore.setState({
				cancelProviderLogin: vi.fn(),
				login: {
					loginId: "l-sec",
					providerId: "antigravity-acp",
					providerName: "Antigravity",
					loginKind: "oauth",
					authUrl: { url: "javascript:alert(1)" },
					deviceCode: { userCode: "SAFE-1", verificationUri: "file:///etc/passwd" },
					infoLinks: [
						{ url: "javascript:void(0)", label: "Evil" },
						{ url: "https://accounts.google.com/o/oauth2/auth", label: "Google" },
					],
				},
			});
			render(<LoginDialog />);
			expect(screen.queryByRole("button", { name: "打开浏览器" })).toBeNull();
			expect(screen.queryByRole("button", { name: "Evil" })).toBeNull();
			expect(screen.queryByRole("button", { name: "file:///etc/passwd" })).toBeNull();
			fireEvent.click(screen.getByRole("button", { name: "Google" }));
			expect(openExternal).toHaveBeenCalledTimes(1);
			expect(openExternal).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth");
		} finally {
			(window as unknown as { pi?: unknown }).pi = origPi;
		}
	});
});
